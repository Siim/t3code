import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { mcpClientScopes } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type LanAsk, type LanRequest, LanSnapshot } from "@t3tools/contracts/lan";
import * as NetService from "@t3tools/shared/Net";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";

import { runCliWith } from "../binCli.ts";

const encodeSnapshot = Schema.encodeSync(LanSnapshot);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeClaims = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      scopes: Schema.Array(Schema.String),
      iat: Schema.Number,
      exp: Schema.Number,
    }),
  ),
);
const decodeMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      _tag: Schema.String,
      tag: Schema.optional(Schema.String),
      id: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
      payload: Schema.optional(Schema.Unknown),
    }),
  ),
);

const EXPIRES = DateTime.makeUnsafe("2026-12-25T12:00:00Z");
const MINI = EnvironmentId.make("environment-mini");
const EMPTY: LanSnapshot = {
  discovery: "on",
  machines: [],
  asks: [],
  requests: [],
  peers: [],
  blocked: [],
};
const ask: LanAsk = {
  id: "ask-1",
  machineId: "machine-1",
  environmentId: MINI,
  label: "Mac mini",
  os: "darwin",
  status: "allowed",
  code: "482913",
  access: "full-access",
  backAccess: "full-access",
  failure: null,
  expiresAt: EXPIRES,
};
const requestFrom = (id: string, code: string): LanRequest => ({
  id,
  environmentId: EnvironmentId.make(`environment-${id}`),
  label: id,
  os: "linux",
  address: "192.168.1.20",
  code,
  status: "pending",
  access: "auto",
  backAccess: "full-access",
  members: ["Linux box"],
  expiresAt: EXPIRES,
});

interface Call {
  readonly tag: string;
  readonly payload: unknown;
  readonly scopes: ReadonlyArray<string>;
  /** How long its session lasts. */
  readonly minutes: number;
}

/**
 * Speaks the `lan.*` calls; `react` is what the server's state becomes after each one. With
 * `stops`, the server goes away once it answered the first.
 */
const serveLan = Effect.fn(function* (
  initial: LanSnapshot,
  react: (call: Call, snapshot: LanSnapshot) => LanSnapshot = (_, snapshot) => snapshot,
  stops = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped();
  const calls: Array<Call> = [];
  const listeners = new Set<() => void>();
  let snapshot = initial;
  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeWS.WebSocketServer>((resume) => {
      const created: NodeWS.WebSocketServer = new NodeWS.WebSocketServer(
        { port: 0, host: "127.0.0.1" },
        () => resume(Effect.succeed(created)),
      );
    }),
    (running) =>
      Effect.callback<void>((resume) => {
        for (const client of running.clients) client.terminate();
        running.close(() => resume(Effect.void));
      }),
  );
  server.on("connection", (socket, upgrade) => {
    const claims = upgrade.headers.authorization?.slice("Bearer ".length).split(".")[0] ?? "";
    const { scopes, iat, exp } = decodeClaims(Buffer.from(claims, "base64url").toString("utf8"));
    socket.on("message", (data) => {
      const message = decodeMessage(data.toString());
      if (message._tag !== "Request" || message.tag === undefined) return;
      const requestId = message.id;
      if (message.tag === "lan.subscribe") {
        const push = () =>
          socket.send(encodeJson({ _tag: "Chunk", requestId, values: [encodeSnapshot(snapshot)] }));
        listeners.add(push);
        socket.on("close", () => listeners.delete(push));
        return push();
      }
      const minutes = (exp - iat) / 60_000;
      const call = { tag: message.tag, payload: message.payload, scopes, minutes };
      calls.push(call);
      snapshot = react(call, snapshot);
      socket.send(encodeJson({ _tag: "Exit", requestId, exit: { _tag: "Success", value: null } }));
      for (const push of listeners) push();
      if (stops) {
        server.close();
        socket.close();
      }
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const stateDir = path.join(baseDir, "userdata");
  yield* fs.makeDirectory(stateDir, { recursive: true });
  yield* fs.writeFileString(
    path.join(stateDir, "server-runtime.json"),
    encodeJson({
      version: 1,
      pid: process.pid,
      port: address.port,
      origin: `http://127.0.0.1:${address.port}`,
      startedAt: "2026-12-25T11:00:00Z",
    }),
  );
  const run = (...args: ReadonlyArray<string>) =>
    runCliWith(["environment", ...args, "--base-dir", baseDir], { version: "0.0.0" }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          FetchHttpClient.layer,
        ),
      ),
    );
  return { calls, run };
});

const testLayer = Layer.mergeAll(NodeServices.layer, TestConsole.layer);
const machine = {
  id: "machine-1",
  environmentId: MINI,
  label: "Mac \u001b[2J\u009b31mmini\u202e\nLinux box: connected",
  os: "darwin" as const,
  connected: false,
};
const tags = (calls: ReadonlyArray<Call>) => calls.map((call) => call.tag);

describe("t3 environment on the local network", () => {
  it.live("connects only once the code is confirmed, and prints no control characters", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const { calls, run } = yield* serveLan(
        { ...EMPTY, machines: [machine] },
        (call, snapshot) => {
          if (call.tag === "lan.ask") {
            Deferred.doneUnsafe(asked, Effect.void);
            return { ...snapshot, asks: [{ ...ask, label: machine.label }] };
          }
          if (call.tag === "lan.finish") {
            return { ...snapshot, asks: [{ ...ask, status: "connected" }] };
          }
          return call.tag === "lan.cancel" ? { ...snapshot, asks: [] } : snapshot;
        },
      );
      const waiting = yield* run("connect", "--all", "--access", "auto").pipe(Effect.forkChild);
      yield* Deferred.await(asked);

      const wrong = yield* run("connect", "--confirm", "482914").pipe(Effect.flip);
      assert.include(String(wrong), "No open request from this computer has the code 482 914.");
      assert.deepEqual(tags(calls), ["lan.ask"]);

      yield* run("connect", "--confirm", "482 913");
      yield* Fiber.join(waiting);
      const finishes = calls.filter((call) => call.tag === "lan.finish");
      assert.deepEqual(
        finishes.map((call) => call.payload),
        [{ askIds: ["ask-1"] }],
      );
      // The session of the second command, not of the one that asked.
      assert.deepEqual(finishes[0]?.scopes, [
        "access:read",
        "access:write",
        ...mcpClientScopes("full-access"),
      ]);
      assert.deepEqual(calls[0]?.payload, {
        machineIds: ["machine-1"],
        access: "auto",
        backAccess: "auto",
      });
      assert.deepEqual(calls[0]?.scopes, [
        "access:read",
        "access:write",
        ...mcpClientScopes("auto"),
      ]);
      // Requests stay open for five minutes, and the session must outlive them.
      for (const { minutes } of calls) assert.equal(minutes, 10);
      const printed = (yield* TestConsole.logLines).map(String);
      assert.isTrue(printed.some((line) => line.includes("t3 environment connect --confirm")));
      for (const line of printed) assert.notMatch(line, /[\p{Cc}\p{Cf}]/u);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("withdraws its open requests when it is interrupted", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const { calls, run } = yield* serveLan(
        { ...EMPTY, machines: [machine] },
        (call, snapshot) => {
          if (call.tag !== "lan.ask") return { ...snapshot, asks: [] };
          Deferred.doneUnsafe(asked, Effect.void);
          return { ...snapshot, asks: [{ ...ask, status: "waiting" }] };
        },
      );
      const waiting = yield* run("connect", "--all").pipe(Effect.forkChild);
      yield* Deferred.await(asked);
      yield* Fiber.interrupt(waiting);
      assert.deepEqual(tags(calls), ["lan.ask", "lan.cancel"]);
      assert.deepEqual(calls[1]?.payload, { askIds: ["ask-1"] });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("says which requests may still be open when the server goes away", () =>
    Effect.gen(function* () {
      const { run } = yield* serveLan(
        { ...EMPTY, machines: [machine] },
        (_, snapshot) => ({ ...snapshot, asks: [{ ...ask, status: "waiting" }] }),
        true,
      );
      const lost = String(yield* run("connect", "--all").pipe(Effect.flip));
      assert.include(lost, "Mac mini: code 482 913, until 2026-12-25T12:00:00.000Z");
      assert.include(lost, "t3 environment connect --confirm");
      assert.include(lost, "t3 environment deny");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("allows exactly the request with the code, and none when the code is shared", () =>
    Effect.gen(function* () {
      const { calls, run } = yield* serveLan({
        ...EMPTY,
        requests: [
          requestFrom("Laptop", "111222"),
          requestFrom("Tower", "333444"),
          requestFrom("Copycat", "333444"),
        ],
      });
      const shared = yield* run("allow", "333444").pipe(Effect.flip);
      assert.include(String(shared), "More than one computer is asking with the code 333 444");
      const unknown = yield* run("allow", "999999").pipe(Effect.flip);
      assert.include(String(unknown), "No computer is asking with the code 999 999.");
      assert.deepEqual(calls, []);

      yield* run("allow", "111", "222", "--access", "read-only", "--one-way");
      assert.deepEqual(calls, [
        {
          tag: "lan.answer",
          payload: {
            requestId: "Laptop",
            answer: { type: "allow", access: "read-only", backAccess: null },
          },
          scopes: ["access:read", "access:write", ...mcpClientScopes("read-only")],
          minutes: 1,
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
