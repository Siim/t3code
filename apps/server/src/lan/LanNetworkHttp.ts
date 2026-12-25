// oxlint-disable effecttsgo/node-builtin-import -- LanChannel hands over raw node:http requests, and node:http sends one request with no proxy and no redirects.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeStreamConsumers from "node:stream/consumers";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { LanAddress } from "./LanChannel.ts";

const MAX_ANSWER_BYTES = 64 * 1024;
const STRANGER_TIMEOUT = "5 seconds";

export interface LanHttpRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  /** Where the connection came from, with an IPv4 address written as one. */
  readonly address: string;
  /** Parsed JSON, or undefined when there was none. */
  readonly body: unknown;
}

export interface LanHttpReply {
  readonly status: number;
  readonly body: unknown;
  /** Runs once the reply went out, for work the other side must not wait on. */
  readonly after?: Effect.Effect<void>;
}

/** One answer for every reason not to talk, so a blocked machine learns nothing from it. */
export const REFUSED: LanHttpReply = { status: 403, body: { error: "refused" } };
export const BUSY: LanHttpReply = { status: 429, body: { error: "busy" } };
export const UNREADABLE: LanHttpReply = { status: 400, body: { error: "unreadable" } };
const FAILED: LanHttpReply = { status: 500, body: { error: "failed" } };

const jsonText = (value: unknown) => JSON.stringify(value);

/** `LanChannel` limits the size, and the time by closing the connection. */
const readBody = (request: NodeHttp.IncomingMessage) =>
  request.method === "GET"
    ? Effect.undefined
    : Effect.tryPromise({
        try: () => NodeStreamConsumers.json(request),
        catch: () => "unreadable" as const,
      });

const plainAddress = (address: string | undefined) =>
  (address ?? "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");

/** Serves JSON on a node:http listener. `run` owns the fibers, so they end with the network. */
export const toListener =
  (
    run: (effect: Effect.Effect<void>) => unknown,
    handle: (request: LanHttpRequest) => Effect.Effect<LanHttpReply>,
  ): NodeHttp.RequestListener =>
  (request, response) => {
    const serve = Effect.gen(function* () {
      const body = yield* readBody(request).pipe(Effect.result);
      const reply =
        body._tag === "Failure"
          ? UNREADABLE
          : yield* handle({
              method: request.method ?? "",
              path: request.url ?? "",
              headers: request.headers,
              address: plainAddress(request.socket.remoteAddress),
              body: body.success,
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("A local network request failed", { cause }).pipe(
                  Effect.as(FAILED),
                ),
              ),
            );
      const text = jsonText(reply.body);
      yield* Effect.callback<void>((resume) => {
        if (response.destroyed || request.socket.destroyed) return resume(Effect.void);
        response.once("close", () => resume(Effect.void));
        response.writeHead(reply.status, {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(text),
          "cache-control": "no-store",
          connection: "close",
        });
        response.end(text, () => resume(Effect.void));
      });
      if (reply.after !== undefined) yield* reply.after;
    });
    run(serve);
  };

/**
 * Whether a stranger's request can have come from another T3 Code server and not from a web page.
 * A page's request carries its origin, cannot send JSON without asking first, and after DNS
 * rebinding names a host instead of the address it reaches.
 */
export const isFromServer = (request: LanHttpRequest): boolean => {
  const host = /^(?:\[([^\]]+)\]|([^:]+))(?::\d{1,5})?$/.exec(request.headers.host ?? "");
  return (
    request.headers.origin === undefined &&
    NodeNet.isIP(host?.[1] ?? host?.[2] ?? "") !== 0 &&
    (request.method === "GET" ||
      /^application\/json\s*(?:;|$)/i.test(request.headers["content-type"] ?? ""))
  );
};

export class LanStrangerError extends Schema.TaggedError<LanStrangerError>()("LanStrangerError", {
  reason: Schema.Literals(["unreachable", "busy", "refused", "incompatible"]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return `The machine could not be asked (${this.reason}).`;
  }
}

export interface StrangerCall {
  readonly target: LanAddress;
  readonly path: string;
  /** Sent as a JSON POST; without it the call is a GET. Anyone on the network can read it. */
  readonly body?: unknown;
}

const callOverHttp = ({ target, path, body }: StrangerCall) =>
  Effect.callback<unknown, LanStrangerError>((resume) => {
    const fail = (reason: LanStrangerError["reason"], cause?: unknown) =>
      resume(
        Effect.fail(new LanStrangerError({ reason, ...(cause === undefined ? {} : { cause }) })),
      );
    const text = body === undefined ? undefined : jsonText(body);
    const request = NodeHttp.request(
      {
        host: target.address,
        port: target.port,
        path,
        method: text === undefined ? "GET" : "POST",
        agent: false,
        headers:
          text === undefined
            ? {}
            : { "content-type": "application/json", "content-length": Buffer.byteLength(text) },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status !== 200) {
          response.destroy();
          return fail(status === 429 ? "busy" : status === 403 ? "refused" : "incompatible");
        }
        const chunks: Array<Buffer> = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.byteLength;
          if (size > MAX_ANSWER_BYTES) {
            response.destroy();
            return fail("incompatible");
          }
          chunks.push(chunk);
        });
        response.once("error", (cause) => fail("unreachable", cause));
        response.once("close", () => fail("unreachable"));
        response.once("end", () => {
          try {
            resume(Effect.succeed(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown));
          } catch (cause) {
            fail("incompatible", cause);
          }
        });
      },
    );
    request.once("error", (cause) => fail("unreachable", cause));
    request.end(text);
    return Effect.sync(() => request.destroy());
  }).pipe(
    Effect.timeoutOrElse({
      duration: STRANGER_TIMEOUT,
      orElse: () => Effect.fail(new LanStrangerError({ reason: "unreachable" })),
    }),
  );

/** One request to a machine whose key nobody confirmed. Tests answer it in memory. */
export const CallStranger = Context.Reference<
  (call: StrangerCall) => Effect.Effect<unknown, LanStrangerError>
>("t3/lan/LanNetworkHttp/CallStranger", { defaultValue: () => callOverHttp });
