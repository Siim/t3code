// oxlint-disable effecttsgo/node-builtin-import -- Effect has no TLS-PSK sockets, and no HTTP server that serves connections accepted elsewhere.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { guardHttpResponseWriteErrors } from "../httpResponseErrorGuard.ts";
import { acceptsPrivateNetworkConnection, isPrivateNetworkAddress } from "../startupAccess.ts";
import * as LanForwardHttp from "./LanForwardHttp.ts";
import * as LanForwards from "./LanForwards.ts";
import { forwardUrl } from "./LanNetworkState.ts";
import { LAN_PORT } from "./LanProtocol.ts";

export class LanChannelError extends Schema.TaggedError<LanChannelError>()("LanChannelError", {
  reason: Schema.Literals([
    /** No connection: gone, asleep, or behind a firewall. */
    "unreachable",
    /** Something answered without the paired key. */
    "identity",
    /** The paired machine answered, but refused the call or sent something unreadable. */
    "refused",
    /** No port could be opened here. */
    "listen",
  ]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "unreachable":
        return "The machine did not answer on the local network.";
      case "identity":
        return "Something else answered at that machine's address.";
      case "refused":
        return "The machine refused the call.";
      case "listen":
        return "No port could be opened for the local network.";
    }
  }
}

export interface LanAddress {
  readonly address: string;
  readonly port: number;
}

export interface LanChannelHandlers {
  /** Serves strangers, over plain HTTP. Nothing secret may pass through it. */
  readonly ask: NodeHttp.RequestListener;
  /**
   * Serves a paired machine's own server, on a connection that proved `key`. The connection may
   * outlive what `keyOf` answered, so what a call may do depends on this key and not on the name.
   */
  readonly control: (from: EnvironmentId, key: Uint8Array) => NodeHttp.RequestListener;
  /**
   * The key shared with a machine, or null to refuse it. Read on every connection. `data` leads to
   * this environment's own server, so a machine may hold a key for `control` alone at first.
   */
  readonly keyOf: (environmentId: EnvironmentId, use: "control" | "data") => Uint8Array | null;
}

export interface LanChannelTarget {
  /** The machine at the other end, which `disconnect` finds its connections by. */
  readonly to: EnvironmentId;
  /** This environment, which the other side looks the key up by. */
  readonly from: EnvironmentId;
  readonly key: Uint8Array;
}

/**
 * The one port strangers and paired machines reach. A paired machine speaks TLS keyed with the
 * secret both sides derived at pairing (ECDHE-PSK), so neither certificates nor IP addresses
 * matter, and its connections go on to this environment's own HTTP server or to `control`.
 * Everything else gets `ask`.
 */
export class LanChannel extends Context.Service<
  LanChannel,
  {
    /** Listens on the machine's local network addresses until the scope closes. */
    readonly listen: (
      handlers: LanChannelHandlers,
    ) => Effect.Effect<{ readonly port: number }, LanChannelError, Scope.Scope>;
    /**
     * Keeps a port on this machine's loopback that leads to a paired machine's HTTP server until the
     * scope closes. The port then stays taken and answers nobody until the process ends, since a
     * request may still bring a token there; so another key for the same machine gets another port.
     * `addresses` is read per connection.
     */
    readonly forward: (
      input: LanChannelTarget & {
        readonly preferredPort: number | null;
        readonly addresses: () => ReadonlyArray<LanAddress>;
      },
    ) => Effect.Effect<{ readonly port: number }, LanChannelError, Scope.Scope>;
    /** One JSON call to a paired machine's `control`. */
    readonly call: (
      input: LanChannelTarget & {
        readonly addresses: ReadonlyArray<LanAddress>;
        readonly path: string;
        readonly body: unknown;
      },
    ) => Effect.Effect<unknown, LanChannelError>;
    /**
     * Drops every open connection to and from a machine that is no longer paired. Call it once
     * `keyOf` returns null for the machine, or it can connect again in between.
     */
    readonly disconnect: (environmentId: EnvironmentId) => Effect.Effect<void>;
  }
>()("t3/lan/LanChannel") {}

const TLS_OPTIONS = {
  // The second is for a runtime without ChaCha20. BoringSSL, which Electron uses, has no
  // ECDHE-PSK cipher with SHA-256.
  ciphers: "ECDHE-PSK-CHACHA20-POLY1305:ECDHE-PSK-AES256-CBC-SHA",
  minVersion: "TLSv1.2",
  maxVersion: "TLSv1.2",
  // Resuming a session skips the key, so a ticket would let a removed machine back in.
  secureOptions:
    NodeCrypto.constants.SSL_OP_NO_TICKET | NodeCrypto.constants.SSL_OP_NO_RENEGOTIATION,
} satisfies NodeTls.SecureContextOptions;
const TLS_HANDSHAKE_BYTE = 0x16;

const PROOF_TIMEOUT = Duration.seconds(5);
const STRANGER_TIMEOUT = Duration.seconds(10);
const CONTROL_TIMEOUT = Duration.seconds(60);
const DIAL_TIMEOUT = Duration.seconds(4);
const DIAL_STAGGER_MS = 200;
const CALL_TIMEOUT = Duration.seconds(30);
const KEEP_ALIVE_MS = 30_000;

const MAX_HEADER_BYTES = 8 * 1024;
const MAX_BODY_BYTES = 64 * 1024;

interface ConnectionLimits {
  readonly total: number;
  readonly perAddress: number;
}
/** Connections that have not proven a key yet. A paired machine opens many at once. */
const UNPROVEN_LIMITS: ConnectionLimits = { total: 256, perAddress: 64 };
const STRANGER_LIMITS: ConnectionLimits = { total: 32, perAddress: 8 };

/** What a connection is for, as its PSK identity says: a call to `control`, or the main server. */
type Purpose = "c" | "d";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const ignoreError = () => undefined;

const destroy = (socket: NodeStream.Duplex) => Effect.sync(() => void socket.destroy());

const errorCode = (error: Error): string =>
  "code" in error && typeof error.code === "string" ? error.code : "";

/** The key comes from X25519, so its hash cannot be searched for the key. */
const keyIdOf = (key: Uint8Array) =>
  NodeCrypto.createHash("sha256").update("t3 lan forward\0").update(key).digest("base64url");

const hasRoom = (
  held: Iterable<NodeNet.Socket>,
  { remoteAddress }: NodeNet.Socket,
  limits: ConnectionLimits,
): boolean => {
  let total = 0;
  let fromAddress = 0;
  for (const socket of held) {
    total += 1;
    if (socket.remoteAddress === remoteAddress) fromAddress += 1;
  }
  return total < limits.total && fromAddress < limits.perAddress;
};

const readIdentity = (
  identity: string,
): { readonly purpose: Purpose; readonly environmentId: EnvironmentId } | null => {
  const match = /^([cd]):(.+)$/.exec(identity);
  return match === null
    ? null
    : { purpose: match[1] as Purpose, environmentId: EnvironmentId.make(match[2]!) };
};

/**
 * An HTTP server for connections handed to it, with one small request on each. Node enforces its
 * request timeouts only on a server that listens, so the caller limits a connection's time.
 */
const makeSmallRequestServer = (
  listenerFor: (socket: NodeNet.Socket) => NodeHttp.RequestListener | undefined,
): NodeHttp.Server => {
  const server = guardHttpResponseWriteErrors(
    NodeHttp.createServer({ maxHeaderSize: MAX_HEADER_BYTES }),
  );
  server.maxRequestsPerSocket = 1;
  server.on("upgrade", (_request, socket) => socket.destroy());
  server.on("request", (request, response) => {
    response.setHeader("connection", "close");
    // Node holds a body to its stated length, so one that states none is refused.
    if (request.headers["transfer-encoding"] !== undefined) {
      response.writeHead(411).end();
      return;
    }
    if (Number(request.headers["content-length"] ?? 0) > MAX_BODY_BYTES) {
      response.writeHead(413).end();
      return;
    }
    const listener = listenerFor(request.socket);
    if (listener === undefined) request.socket.destroy();
    else listener(request, response);
  });
  return server;
};

const bind = (server: NodeNet.Server, host: string, port: number) =>
  Effect.callback<{ readonly port: number }, LanChannelError>((resume) => {
    const onError = (cause: Error) =>
      resume(Effect.fail(new LanChannelError({ reason: "listen", cause })));
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      resume(Effect.succeed({ port: (server.address() as NodeNet.AddressInfo).port }));
    });
  });

/** Listens on the port, or any free one, until the scope closes. That ends its connections too. */
const openListener = Effect.fnUntraced(function* (input: {
  readonly host: string;
  readonly port: number;
  readonly accept: (socket: NodeNet.Socket) => void;
}) {
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer(
    {
      // A client may end its side and still wait for the answer.
      allowHalfOpen: true,
      noDelay: true,
      keepAlive: true,
      keepAliveInitialDelay: KEEP_ALIVE_MS,
    },
    (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.on("error", ignoreError);
      input.accept(socket);
    },
  );
  // A failed accept, such as EMFILE, lands here and leaves the listener working.
  server.on("error", ignoreError);
  // The environment's own server is what keeps the process running.
  server.unref();
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      server.close();
      for (const socket of sockets) socket.destroy();
    }),
  );
  return yield* bind(server, input.host, input.port).pipe(
    Effect.catchTags({ LanChannelError: () => bind(server, input.host, 0) }),
  );
});

const post = (socket: NodeTls.TLSSocket, path: string, body: string) =>
  Effect.callback<string, LanChannelError>((resume) => {
    const fail = (cause: Error) =>
      resume(
        Effect.fail(
          new LanChannelError({
            reason: errorCode(cause).startsWith("HPE_") ? "refused" : "unreachable",
            cause,
          }),
        ),
      );
    const refuse = () => resume(Effect.fail(new LanChannelError({ reason: "refused" })));
    const request = NodeHttp.request(
      {
        method: "POST",
        path,
        createConnection: () => socket,
        headers: {
          host: "lan",
          connection: "close",
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status < 200 || status > 299) {
          refuse();
          return;
        }
        const chunks: Array<Buffer> = [];
        let size = 0;
        response.on("error", fail);
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BODY_BYTES) refuse();
          else chunks.push(chunk);
        });
        response.on("end", () => resume(Effect.succeed(Buffer.concat(chunks).toString("utf8"))));
      },
    );
    request.on("error", fail);
    request.end(body);
  });

/** @public */
export const make = (
  mainServer: NodeNet.Server,
  options: {
    readonly host?: string;
    readonly port?: number;
    readonly accepts?: (socket: NodeNet.Socket) => boolean;
  } = {},
): LanChannel["Service"] => {
  const accepts = options.accepts ?? acceptsPrivateNetworkConnection;
  const connections = new Map<EnvironmentId, Set<NodeStream.Duplex>>();
  /** By machine and key, like `forwarding`. */
  const forwardPorts = new Map<string, number>();
  /** What takes the connections to each forward that is open now. */
  const forwarding = new Map<string, (client: NodeNet.Socket) => void>();

  const track = (environmentId: EnvironmentId, socket: NodeStream.Duplex) => {
    const sockets = connections.get(environmentId) ?? new Set();
    connections.set(environmentId, sockets);
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
      if (sockets.size === 0 && connections.get(environmentId) === sockets) {
        connections.delete(environmentId);
      }
    });
  };

  const listen: LanChannel["Service"]["listen"] = Effect.fn("LanChannel.listen")(
    function* (handlers) {
      const run = yield* FiberSet.makeRuntime();
      const destroyAfter = (socket: NodeStream.Duplex, time: Duration.Duration) => {
        const fiber = run(destroy(socket).pipe(Effect.delay(time)));
        const cancel = () => fiber.interruptUnsafe();
        socket.once("close", cancel);
        return cancel;
      };

      /** Each with what stops its clock. */
      const unproven = new Map<NodeNet.Socket, () => void>();
      const strangers = new Set<NodeNet.Socket>();
      interface Caller {
        readonly purpose: Purpose;
        readonly environmentId: EnvironmentId;
        readonly key: Uint8Array;
      }
      const callers = new WeakMap<NodeTls.TLSSocket, Caller>();
      const controllers = new WeakMap<NodeNet.Socket, Caller>();

      const askServer = makeSmallRequestServer(() => handlers.ask);
      const controlServer = makeSmallRequestServer((socket) => {
        const caller = controllers.get(socket);
        return caller === undefined
          ? undefined
          : handlers.control(caller.environmentId, caller.key);
      });

      const secureServer = NodeTls.createServer({
        ...TLS_OPTIONS,
        pskCallback: (socket, identity) => {
          // An exception here would end the process, and a stranger picks the identity.
          try {
            const caller = callers.has(socket) ? null : readIdentity(identity);
            const key =
              caller === null
                ? null
                : handlers.keyOf(caller.environmentId, caller.purpose === "c" ? "control" : "data");
            if (caller === null || key === null) return null;
            callers.set(socket, { ...caller, key });
            // Before the key is proven, so that `disconnect` ends a handshake under way as well.
            track(caller.environmentId, socket);
            return key;
          } catch {
            return null;
          }
        },
      });
      secureServer.on("tlsClientError", (_error, socket) => socket.destroy());
      secureServer.on("secureConnection", (socket) => {
        socket.on("error", ignoreError);
        for (const [accepted, stopClock] of unproven) {
          if (
            accepted.remotePort === socket.remotePort &&
            accepted.remoteAddress === socket.remoteAddress &&
            accepted.localAddress === socket.localAddress
          ) {
            stopClock();
            unproven.delete(accepted);
          }
        }
        const caller = callers.get(socket);
        if (caller === undefined) {
          socket.destroy();
          return;
        }
        if (caller.purpose === "c") {
          controllers.set(socket, caller);
          destroyAfter(socket, CONTROL_TIMEOUT);
          controlServer.emit("connection", socket);
          return;
        }
        // The client at the far end of the tunnel speaks http, and the main server would
        // otherwise expect https URLs in DPoP proofs and set cookies for https only.
        Object.defineProperty(socket, "encrypted", { value: false });
        mainServer.emit("connection", socket);
      });

      const accept = (socket: NodeNet.Socket) => {
        if (!accepts(socket) || !hasRoom(unproven.keys(), socket, UNPROVEN_LIMITS)) {
          socket.destroy();
          return;
        }
        const stopClock = destroyAfter(socket, PROOF_TIMEOUT);
        unproven.set(socket, stopClock);
        socket.once("close", () => {
          unproven.delete(socket);
          strangers.delete(socket);
        });
        socket.once("readable", () => {
          const first: unknown = socket.read(1);
          if (!Buffer.isBuffer(first)) {
            socket.destroy();
            return;
          }
          socket.unshift(first);
          if (first[0] === TLS_HANDSHAKE_BYTE) {
            secureServer.emit("connection", socket);
            return;
          }
          stopClock();
          unproven.delete(socket);
          if (!hasRoom(strangers, socket, STRANGER_LIMITS)) {
            socket.destroy();
            return;
          }
          strangers.add(socket);
          destroyAfter(socket, STRANGER_TIMEOUT);
          askServer.emit("connection", socket);
        });
      };

      return yield* openListener({
        host: options.host ?? "0.0.0.0",
        port: options.port ?? LAN_PORT,
        accept,
      });
    },
  );

  /** Tries the addresses at short intervals, and keeps the first that proves the key. */
  const dial = Effect.fnUntraced(function* (
    purpose: Purpose,
    target: LanChannelTarget,
    addresses: ReadonlyArray<LanAddress>,
  ) {
    const opened = new Set<NodeTls.TLSSocket>();
    let refusal: LanChannelError | undefined;

    const attempt = ({ address, port }: LanAddress) =>
      Effect.callback<NodeTls.TLSSocket, LanChannelError>((resume) => {
        // Addresses come from the network, and must not lead to a name lookup or the internet.
        if (!isPrivateNetworkAddress(address)) {
          resume(Effect.fail(new LanChannelError({ reason: "unreachable" })));
          return;
        }
        // Node's types leave out `allowHalfOpen`.
        const connection: NodeTls.ConnectionOptions & { readonly allowHalfOpen: boolean } = {
          ...TLS_OPTIONS,
          host: address,
          port,
          allowHalfOpen: true,
          // No certificates here: the handshake fails unless both sides hold the key.
          checkServerIdentity: () => undefined,
          pskCallback: () => ({ psk: target.key, identity: `${purpose}:${target.from}` }),
        };
        const socket = NodeTls.connect(connection);
        socket.setNoDelay(true);
        socket.setKeepAlive(true, KEEP_ALIVE_MS);
        opened.add(socket);
        track(target.to, socket);
        socket.on("error", (cause) => {
          const identity = /^(ERR_SSL_|EPROTO$)/.test(errorCode(cause));
          const error = new LanChannelError({
            reason: identity ? "identity" : "unreachable",
            cause,
          });
          if (identity) refusal = error;
          resume(Effect.fail(error));
        });
        const onClose = () => resume(Effect.fail(new LanChannelError({ reason: "unreachable" })));
        socket.once("close", onClose);
        socket.once("secureConnect", () => {
          socket.off("close", onClose);
          resume(Effect.succeed(socket));
        });
      }).pipe(
        Effect.timeoutOrElse({
          duration: DIAL_TIMEOUT,
          orElse: () => Effect.fail(new LanChannelError({ reason: "unreachable" })),
        }),
      );

    if (addresses.length === 0) return yield* new LanChannelError({ reason: "unreachable" });
    return yield* Effect.raceAll(
      addresses.map((address, index) =>
        attempt(address).pipe(Effect.delay(Duration.millis(index * DIAL_STAGGER_MS))),
      ),
    ).pipe(
      Effect.mapError((error) => refusal ?? error),
      Effect.onExit((exit) =>
        Effect.sync(() => {
          for (const socket of opened) {
            if (!Exit.isSuccess(exit) || exit.value !== socket) socket.destroy();
          }
        }),
      ),
    );
  });

  const withConnection = <A, E>(
    purpose: Purpose,
    target: LanChannelTarget,
    addresses: ReadonlyArray<LanAddress>,
    use: (socket: NodeTls.TLSSocket) => Effect.Effect<A, E>,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      restore(dial(purpose, target, addresses)).pipe(
        Effect.flatMap((socket) => restore(use(socket)).pipe(Effect.ensuring(destroy(socket)))),
      ),
    );

  const forwardPort = Effect.fnUntraced(function* (lead: string, preferred: number | null) {
    const kept = forwardPorts.get(lead);
    if (kept !== undefined) return kept;
    const { port } = yield* openListener({
      host: "127.0.0.1",
      port: preferred ?? 0,
      accept: (client) => {
        const take = forwarding.get(lead);
        if (take === undefined) client.destroy();
        else take(client);
      },
      // Never closed, so that the port stays taken.
    }).pipe(Scope.provide(Scope.makeUnsafe()));
    forwardPorts.set(lead, port);
    return port;
  }, Effect.uninterruptible);

  const forward: LanChannel["Service"]["forward"] = Effect.fn("LanChannel.forward")(
    function* (input) {
      const run = yield* FiberSet.makeRuntime();
      const accept = (client: NodeNet.Socket) => {
        track(input.to, client);
        const stopDialing = () => fiber.interruptUnsafe();
        const fiber = run(
          Effect.suspend(() =>
            withConnection("d", input, input.addresses(), (peer) => {
              client.off("close", stopDialing);
              return LanForwardHttp.relay(client, peer);
            }),
          ).pipe(Effect.ignore, Effect.ensuring(destroy(client))),
        );
        client.once("close", stopDialing);
      };
      const held = yield* LanForwards.LanForwards;
      const keyId = keyIdOf(input.key);
      const lead = `${keyId}:${input.to}`;
      const port = yield* forwardPort(lead, input.preferredPort);
      const url = forwardUrl(port);
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          forwarding.set(lead, accept);
          held.set(url, { environmentId: input.to, keyId });
        }),
        () =>
          Effect.sync(() => {
            if (forwarding.get(lead) !== accept) return;
            forwarding.delete(lead);
            held.delete(url);
          }),
      );
      return { port };
    },
  );

  const call: LanChannel["Service"]["call"] = Effect.fn("LanChannel.call")(function* (input) {
    const body = yield* encodeJson(input.body).pipe(Effect.orDie);
    const answer = yield* withConnection("c", input, input.addresses, (socket) =>
      post(socket, input.path, body),
    ).pipe(
      Effect.timeoutOrElse({
        duration: CALL_TIMEOUT,
        orElse: () => Effect.fail(new LanChannelError({ reason: "unreachable" })),
      }),
    );
    // Without the parser's error, which quotes the answer and so perhaps a link code.
    const decoded = decodeJson(answer);
    if (Option.isNone(decoded)) return yield* new LanChannelError({ reason: "refused" });
    return decoded.value;
  });

  const disconnect: LanChannel["Service"]["disconnect"] = Effect.fn("LanChannel.disconnect")(
    (environmentId) =>
      Effect.sync(() => {
        for (const socket of connections.get(environmentId) ?? []) socket.destroy();
      }),
  );

  return LanChannel.of({ listen, forward, call, disconnect });
};

export const layer = (mainServer: () => NodeNet.Server) =>
  Layer.sync(LanChannel, () => make(mainServer()));
