// oxlint-disable effecttsgo/node-builtin-import -- Drives the channel with real sockets.
import * as NodeCrypto from "node:crypto";
import type * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";

import * as LanChannel from "./LanChannel.ts";
import * as LanForwards from "./LanForwards.ts";

const HERE = EnvironmentId.make("here");
const THERE = EnvironmentId.make("there");
const LOOPBACK = "127.0.0.1";

/** The paired machine: its own server answers "main", a stranger gets "ask", a call its caller. */
const openMachine = Effect.fnUntraced(function* (accepts?: () => boolean) {
  const reached: Array<string> = [];
  /** Answers that were begun and stay open. */
  const streams = yield* Queue.unbounded<NodeHttp.ServerResponse>();
  const main = NodeHttp.createServer((request, response) => {
    reached.push("main");
    if (request.method === "POST") {
      request.pipe(response);
      return;
    }
    if (typeof request.headers["x-answer"] === "string") {
      const [status, headers]: [number, Array<string>] = JSON.parse(request.headers["x-answer"]);
      response.writeHead(status, headers).end("answer");
      return;
    }
    if (request.url === "/stream") {
      response.write("first");
      Queue.offerUnsafe(streams, response);
      return;
    }
    if (request.url === "/headers") {
      response.setHeader("Set-Cookie", ["t3_session=theirs", "t3_session_3773=; Max-Age=0"]);
      response.setHeader("Clear-Site-Data", '"cookies"');
      response.setHeader("X-Kept", ["one", "two"]);
      response.end(JSON.stringify(request.rawHeaders));
      return;
    }
    const encrypted = "encrypted" in request.socket && request.socket.encrypted === true;
    response.end(encrypted ? "main, encrypted" : "main, plain");
  });
  main.on("upgrade", (request, socket, head) => {
    socket.on("error", () => undefined);
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: echo\r\nSet-Cookie: t3_session=theirs\r\nX-Kept: one\r\n\r\nearly ${JSON.stringify(request.rawHeaders)}\n`,
    );
    socket.write(head);
    socket.pipe(socket);
  });
  const key = NodeCrypto.randomBytes(32);
  const keys = new Map<EnvironmentId, Uint8Array>([[HERE, key]]);
  const channel = LanChannel.make(main, {
    host: LOOPBACK,
    port: 0,
    ...(accepts === undefined ? {} : { accepts }),
  });
  const { port } = yield* channel.listen({
    ask: (_request, response) => {
      reached.push("ask");
      response.end("ask");
    },
    control: (from, proven) => (_request, response) => {
      reached.push("control");
      response.end(JSON.stringify({ from, proved: key.equals(proven) }));
    },
    keyOf: (environmentId) => keys.get(environmentId) ?? null,
  });
  return { channel, key, keys, main, port, reached, streams, address: { address: LOOPBACK, port } };
});

type Machine = Effect.Success<ReturnType<typeof openMachine>>;

const callAs = (machine: Machine, from: EnvironmentId, key: Uint8Array) =>
  LanChannel.make(NodeHttp.createServer()).call({
    from,
    to: THERE,
    key,
    addresses: [machine.address],
    path: "/control/v1/agreed",
    body: { from: "someone else" },
  });

/** Everything the other side sends until it closes, for a socket that writes `text` first. */
const exchange = (socket: NodeNet.Socket, text: string) =>
  Effect.callback<string>((resume) => {
    let received = "";
    const finish = () => resume(Effect.succeed(received));
    socket.on("data", (chunk) => (received += chunk.toString("latin1")));
    socket.on("error", finish);
    socket.on("end", finish);
    socket.on("close", finish);
    socket.write(text);
    return Effect.sync(() => socket.destroy());
  });

const dialTls = (machine: Machine, identity: string, session?: Buffer) =>
  Effect.callback<NodeTls.TLSSocket | "refused">((resume) => {
    const socket = NodeTls.connect({
      host: LOOPBACK,
      port: machine.port,
      ciphers: "ECDHE-PSK-CHACHA20-POLY1305",
      maxVersion: "TLSv1.2",
      checkServerIdentity: () => undefined,
      pskCallback: () => ({ psk: machine.key, identity }),
      ...(session === undefined ? {} : { session }),
    });
    socket.once("secureConnect", () => resume(Effect.succeed(socket)));
    socket.on("error", () => resume(Effect.succeed("refused")));
  });

const openForward = Effect.fnUntraced(function* (
  machine: Machine,
  addresses: ReadonlyArray<LanChannel.LanAddress> = [machine.address],
) {
  const channel = LanChannel.make(NodeHttp.createServer());
  const { port } = yield* channel.forward({
    from: HERE,
    to: THERE,
    key: machine.key,
    preferredPort: null,
    addresses: () => addresses,
  });
  return { channel, port };
});

const get = (path: string) => `GET ${path} HTTP/1.1\r\nHost: t3\r\nConnection: close\r\n\r\n`;

/** What arrives after `text` was sent, up to and including `last`. */
const until = (socket: NodeNet.Socket, text: string, last: string) =>
  Effect.callback<string>((resume) => {
    let received = "";
    const onData = (chunk: Buffer) => {
      received += chunk.toString("latin1");
      if (!received.includes(last)) return;
      socket.off("data", onData);
      resume(Effect.succeed(received));
    };
    socket.on("data", onData);
    socket.write(text);
  });

/** Opens an echo connection through a forward, as a WebSocket would, with a frame sent early. */
const openEcho = Effect.fnUntraced(function* (port: number, headers = "") {
  const socket = NodeNet.connect({ host: LOOPBACK, port });
  socket.on("error", () => undefined);
  const opened = yield* until(
    socket,
    `GET /ws HTTP/1.1\r\nHost: t3\r\nConnection: Upgrade\r\nUpgrade: echo\r\n${headers}\r\nsent early`,
    "sent early",
  );
  return { socket, opened };
});

const request = (options: NodeHttp.RequestOptions, body: ReadonlyArray<Buffer> = []) =>
  Effect.callback<{
    readonly answer: NodeHttp.IncomingMessage;
    readonly body: Buffer;
    readonly socket: NodeNet.Socket;
  }>((resume) => {
    const sent = NodeHttp.request({ host: LOOPBACK, ...options }, (answer) => {
      const { socket } = answer;
      const chunks: Array<Buffer> = [];
      answer.on("data", (chunk: Buffer) => chunks.push(chunk));
      answer.on("end", () =>
        resume(Effect.succeed({ answer, body: Buffer.concat(chunks), socket })),
      );
    });
    for (const chunk of body) sent.write(chunk);
    sent.end();
  });

/** Resolves once `emitter` has emitted one of `events`, from when this is called. */
const heard = (emitter: NodeEvents.EventEmitter, ...events: ReadonlyArray<string>) => {
  const event = Deferred.makeUnsafe<void>();
  for (const name of events) emitter.once(name, () => Deferred.doneUnsafe(event, Effect.void));
  return Deferred.await(event);
};

describe("LanChannel", () => {
  it.live("refuses a wrong key, an unknown machine and an address outside the network", () =>
    Effect.gen(function* () {
      const machine = yield* openMachine();
      const refusal = (target: Machine, from: EnvironmentId, key: Uint8Array) =>
        callAs(target, from, key).pipe(
          Effect.match({ onFailure: ({ reason }) => reason, onSuccess: () => "answered" }),
        );
      expect(yield* refusal(machine, HERE, NodeCrypto.randomBytes(32))).toBe("identity");
      expect(yield* refusal(machine, EnvironmentId.make("stranger"), machine.key)).toBe("identity");

      const closed = yield* openMachine(() => false);
      expect(yield* refusal(closed, HERE, closed.key)).toBe("unreachable");
      expect([...machine.reached, ...closed.reached]).toEqual([]);
    }),
  );

  it.live("serves each connection only what its authenticated identity names", () =>
    Effect.gen(function* () {
      const machine = yield* openMachine();
      expect(yield* callAs(machine, HERE, machine.key)).toEqual({ from: HERE, proved: true });
      expect(machine.reached).toEqual(["control"]);

      const data = yield* dialTls(machine, `d:${HERE}`);
      if (data === "refused") throw new Error("Expected the paired machine to be let in");
      // The main server would otherwise build https URLs for a client that speaks http.
      expect(yield* exchange(data, get("/control/v1/agreed"))).toContain("main, plain");
      expect(machine.reached).toEqual(["control", "main"]);
      expect(yield* dialTls(machine, `x:${HERE}`)).toBe("refused");
    }),
  );

  it.live("gives a stranger one small request to ask, and nothing else", () =>
    Effect.gen(function* () {
      const machine = yield* openMachine();
      const send = (text: string) =>
        exchange(NodeNet.connect({ host: LOOPBACK, port: machine.port }), text);
      const pipelined = yield* send(
        "GET /control/v1/agreed HTTP/1.1\r\nHost: t3\r\n\r\nGET / HTTP/1.1\r\nHost: t3\r\n\r\n",
      );
      expect(pipelined.match(/HTTP\/1\.1 200/g)).toHaveLength(1);
      expect(machine.reached).toEqual(["ask"]);

      const post = (header: string) => send(`POST / HTTP/1.1\r\nHost: t3\r\n${header}\r\n\r\n`);
      expect(yield* post("Content-Length: 1000000")).toContain("413");
      expect(yield* post("Transfer-Encoding: chunked")).toContain("411");
      expect(yield* post(`X-Large: ${"x".repeat(20_000)}`)).toContain("431");
      expect(yield* post("Connection: Upgrade\r\nUpgrade: websocket")).toBe("");
      expect(machine.reached).toEqual(["ask"]);
    }),
  );

  it.live("forwards upgrades and large bodies, past a dead address", () =>
    Effect.gen(function* () {
      const machine = yield* openMachine();
      const gone = yield* Effect.scoped(openMachine());
      const { port } = yield* openForward(machine, [gone.address, machine.address]);

      const { socket } = yield* openEcho(port);
      expect(yield* until(socket, "ping", "ping")).toBe("ping");
      socket.destroy();

      const parts = [
        NodeCrypto.randomBytes(8 * 1024 * 1024),
        NodeCrypto.randomBytes(3 * 1024 * 1024),
      ];
      const { body } = yield* request({ port, method: "POST" }, parts);
      expect(body.equals(Buffer.concat(parts))).toBe(true);
    }),
  );

  it.live("keeps cookies on their own side of a forward, and passes on everything else", () =>
    Effect.gen(function* () {
      const machine = yield* openMachine();
      const { port } = yield* openForward(machine);
      const agent = new NodeHttp.Agent({ keepAlive: true, maxSockets: 1 });
      const passed = [
        ["Host", `127.0.0.1:${port}`],
        ["Authorization", "DPoP token"],
        ["DPoP", "proof"],
        ["Origin", "http://127.0.0.1:3773"],
        ["X-Twice", "one"],
        ["x-twice", "two"],
      ].flat();
      const sockets = new Set<NodeNet.Socket>();
      for (const name of ["Cookie", "COOKIE"]) {
        const headers = [name, "t3_session_3773=secret", ...passed];
        const { answer, body, socket } = yield* request({ port, path: "/headers", headers, agent });
        sockets.add(socket);
        expect(JSON.parse(body.toString())).toEqual([...passed, "Connection", "keep-alive"]);
        expect(answer.headers).toMatchObject({ "x-kept": "one, two" });
        expect(answer.headers).not.toHaveProperty("set-cookie");
        expect(answer.headers).not.toHaveProperty("clear-site-data");
      }
      // Both went over one connection, which ends when the other machine ends its own, and long
      // before it would time out here.
      expect(sockets.size).toBe(1);
      const closed = heard([...sockets][0]!, "close");
      machine.main.closeIdleConnections();
      yield* closed.pipe(Effect.timeout("30 seconds"));

      const { socket, opened } = yield* openEcho(
        port,
        "Cookie: t3_session_3773=secret\r\nA: b\r\n",
      );
      socket.destroy();
      expect(opened).toContain("HTTP/1.1 101 Switching Protocols\r\n");
      expect(opened).toContain("X-Kept: one\r\n");
      expect(opened).toContain('"A","b"');
      expect(opened).not.toMatch(/cookie|secret|theirs/i);
    }),
  );

  it.live("never lets the other machine's documents run on 127.0.0.1", () =>
    Effect.gen(function* () {
      const machine = yield* openMachine();
      const { port } = yield* openForward(machine);
      type Headers = ReadonlyArray<readonly [name: string, value: string]>;
      const ask = (status: number, headers: Headers, asking: Record<string, string> = {}) =>
        request({
          port,
          headers: { ...asking, "X-Answer": JSON.stringify([status, headers.flat()]) },
        });
      const headersOf = (status: number, headers: Headers) =>
        ask(status, headers).pipe(Effect.map(({ answer }) => answer.headersDistinct));

      const sandbox = "sandbox allow-scripts allow-forms allow-popups allow-downloads";
      const html = ["Content-Type", "text/html"] as const;
      const pdf = ["Content-Type", "application/pdf"] as const;
      const inline = ["Content-Disposition", "inline"] as const;
      const saved = ["Content-Disposition", 'attachment; filename="page.html"'] as const;
      const own = ["Content-Security-Policy", "script-src *"] as const;
      const sniffed = ["X-Content-Type-Options", "sniff"] as const;

      expect((yield* headersOf(200, [html, own]))["content-security-policy"]).toEqual([
        own[1],
        sandbox,
      ]);
      const posing: ReadonlyArray<readonly [number, Headers]> = [
        [200, []],
        [200, [["Content-Type", "image/svg+xml"]]],
        [200, [pdf, html]],
        [200, [["Content-Type", "application/pdf, text/html"]]],
        [200, [pdf, ["Connection", "content-type"]]],
        [200, [html, saved, inline]],
        [200, [html, saved, ["Connection", "content-disposition"]]],
        [200, [html, own, ["Connection", "content-security-policy"]]],
        [206, [html, saved]],
        [302, [html, saved]],
        [404, [html, saved]],
      ];
      for (const [status, headers] of posing) {
        const { "content-security-policy": policies } = yield* headersOf(status, headers);
        expect(policies, JSON.stringify([status, headers])).toContain(sandbox);
      }

      for (const shown of [[pdf], [html, saved]]) {
        const headers = yield* headersOf(200, [...shown, sniffed]);
        expect(headers).not.toHaveProperty("content-security-policy");
        expect(headers["x-content-type-options"]).toEqual(["nosniff"]);
      }

      // These change the headers of what a browser has stored.
      const stored = yield* headersOf(304, [html, inline, own, sniffed, ["ETag", "new"]]);
      expect(stored).toMatchObject({ etag: ["new"] });
      const partial = yield* headersOf(206, [pdf, inline, own]);
      expect(partial).toMatchObject({ "content-type": [pdf[1]] });
      for (const name of ["content-type", "content-disposition", "content-security-policy"]) {
        expect(stored).not.toHaveProperty(name);
        if (name !== "content-type") expect(partial).not.toHaveProperty(name);
      }

      const multipart = ["Content-Type", "multipart/x-mixed-replace; boundary=part"] as const;
      const page = yield* ask(200, [multipart], { "Sec-Fetch-Dest": "document" });
      expect(page.answer.statusCode).toBe(403);
      const image = yield* ask(200, [multipart], { "Sec-Fetch-Dest": "image" });
      expect(image.answer.headers).toMatchObject({ "cache-control": "no-store" });

      const before = machine.reached.length;
      const worker = yield* ask(200, [], { "Service-Worker": "script" });
      expect(worker.answer.statusCode).toBe(403);
      expect(machine.reached).toHaveLength(before);

      // The policy says nothing to a fetch, but the browser may show the stored answer later.
      const fetched = [
        ["Content-Type", "application/json"],
        ["Access-Control-Allow-Origin", "*"],
        ["Access-Control-Expose-Headers", "etag"],
        ["Cache-Control", "private, max-age=3600"],
        ["Vary", "Origin"],
      ] as const;
      const { answer, body } = yield* ask(200, fetched, { "Sec-Fetch-Dest": "empty" });
      expect(answer.rawHeaders.slice(0, 2 * fetched.length)).toEqual(fetched.flat());
      expect(answer.headersDistinct["content-security-policy"]).toEqual([sandbox]);
      expect(body.toString()).toBe("answer");
    }),
  );

  it.live("ends a stream on one side when the other gives it up", () =>
    Effect.gen(function* () {
      const machine = yield* openMachine();
      const { port } = yield* openForward(machine);
      const open = Effect.callback<NodeHttp.IncomingMessage>((resume) => {
        NodeHttp.get({ host: LOOPBACK, port, path: "/stream" }, (answer) => {
          answer.on("error", () => undefined);
          answer.once("data", () => resume(Effect.succeed(answer)));
        }).on("error", () => undefined);
      });

      const left = yield* open;
      const leftThere = heard(yield* Queue.take(machine.streams), "close");
      left.destroy();
      yield* leftThere;

      const cut = yield* open;
      // Never "end", which would make a cut answer look whole.
      const cutHere = heard(cut, "aborted");
      (yield* Queue.take(machine.streams)).destroy();
      yield* cutHere;
      expect(cut.complete).toBe(false);
    }),
  );

  it.live("cuts a removed machine off, and does not let it resume", () =>
    Effect.gen(function* () {
      const machine = yield* openMachine();
      const forward = yield* openForward(machine);

      const { socket: forwarded } = yield* openEcho(forward.port);
      const forwardedClosed = heard(forwarded, "end", "close");
      yield* forward.channel.disconnect(THERE);
      yield* forwardedClosed;

      const direct = yield* dialTls(machine, `d:${HERE}`);
      if (direct === "refused") throw new Error("Expected the paired machine to be let in");
      direct.resume();
      const session = direct.getSession();
      const directClosed = heard(direct, "end", "close");
      machine.keys.delete(HERE);
      yield* machine.channel.disconnect(HERE);
      yield* directClosed;

      expect(yield* dialTls(machine, `d:${HERE}`, session)).toBe("refused");
      const refused = NodeNet.connect({ host: LOOPBACK, port: forward.port });
      expect(yield* exchange(refused, get("/"))).toBe("");
    }),
  );

  it.live("vouches for a forward only while it is open, and never gives its port away", () =>
    Effect.gen(function* () {
      const machine = yield* openMachine();
      const held = yield* LanForwards.LanForwards;
      const { channel, port, keyId } = yield* Effect.scoped(
        Effect.gen(function* () {
          const { channel, port } = yield* openForward(machine);
          const forward = held.get(`http://${LOOPBACK}:${port}`);
          expect(forward?.environmentId).toBe(THERE);
          return { channel, port, keyId: forward?.keyId };
        }),
      );
      expect(held.has(`http://${LOOPBACK}:${port}`)).toBe(false);

      // Whoever holds another key took over the ID, and gets nothing meant for the first one.
      const another = yield* channel.forward({
        from: HERE,
        to: THERE,
        key: NodeCrypto.randomBytes(32),
        preferredPort: port,
        addresses: () => [machine.address],
      });
      expect(another.port).not.toBe(port);
      expect(held.get(`http://${LOOPBACK}:${another.port}`)?.keyId).not.toBe(keyId);

      const late = NodeNet.connect({ host: LOOPBACK, port });
      expect(yield* exchange(late, get("/"))).toBe("");
      expect(machine.reached).toEqual([]);
      const impostor = NodeNet.createServer();
      const taken = yield* Effect.callback<string>((resume) => {
        impostor.once("error", (error) => resume(Effect.succeed(String(error))));
        impostor.listen(port, LOOPBACK, () => resume(Effect.succeed("listening")));
        return Effect.sync(() => impostor.close());
      });
      expect(taken).toContain("EADDRINUSE");
    }),
  );
});
