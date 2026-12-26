import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
} from "@t3tools/contracts/environmentConnectHttp";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { isDirectRouteRequest, normalizeIpAddress } from "../auth/utils.ts";
import { isLoopbackHost } from "../startupAccess.ts";
import * as LinkAsks from "./LinkAsks.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";

// The response is a credential.
const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, { "cache-control": "no-store", pragma: "no-cache" }),
  ),
);

/**
 * The address a request to link comes from, or undefined unless it comes from another machine on
 * the local network, straight from its server. A tunnel or proxy brings in anyone, and connects
 * from this machine or says it forwards; a browser names the page behind the request.
 */
export const askingAddress = (request: HttpServerRequest.HttpServerRequest, remote?: string) => {
  const address = normalizeIpAddress(remote);
  return address === undefined ||
    isLoopbackHost(address) ||
    !isDirectRouteRequest(request) ||
    request.headers.origin !== undefined
    ? undefined
    : address;
};

const askedFrom = Effect.fnUntraced(function* (encrypted: boolean) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  yield* noStore;
  const { socket } = NodeHttpServerRequest.toIncomingMessage(request);
  const address = askingAddress(request, socket.remoteAddress);
  if (address === undefined || (encrypted && !("encrypted" in socket))) {
    return yield* new EnvironmentHttpForbiddenError({
      message: "Only a machine on the local network can ask to link here.",
    });
  }
  return address;
});

/**
 * The requests to link carry no session: `LinkAsks` has a person answer them.
 *
 * A link session is accepted on `/mcp` and here, nowhere else. This is a route and not an MCP
 * tool so that no agent's tool list can hold it: thread credentials never authenticate here.
 */
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "peerLink",
  Effect.fnUntraced(function* (handlers) {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const issuer = yield* PeerClientPairing.PeerClientPairingIssuer;
    const linkAsks = yield* LinkAsks.LinkAsks;
    const asks = handlers
      .handle(
        "askOpen",
        Effect.fn("environment.peerLink.askOpen")(function* ({ payload }) {
          return yield* linkAsks.open(payload, yield* askedFrom(false));
        }),
      )
      .handle(
        "askReveal",
        Effect.fn("environment.peerLink.askReveal")(function* ({ payload }) {
          return yield* linkAsks.reveal(payload, yield* askedFrom(true)).pipe(
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (cause) =>
              Effect.logError("Could not make a pairing code for an approved link.", {
                cause,
              }).pipe(
                Effect.andThen(
                  new EnvironmentHttpInternalServerError({
                    message: "The pairing could not be created.",
                  }),
                ),
              ),
            ),
          );
        }),
      )
      .handle(
        "askBack",
        Effect.fn("environment.peerLink.askBack")(function* ({ payload }) {
          yield* linkAsks.back(payload, yield* askedFrom(true));
        }),
      );
    return asks.handle(
      "clientPairing",
      Effect.fn("environment.peerLink.clientPairing")(function* (args) {
        const request = yield* HttpServerRequest.HttpServerRequest;
        yield* noStore;
        // A browser never holds a link's token; refuse one before reading credentials, as `/mcp` does.
        if (request.headers.origin !== undefined) {
          return yield* new EnvironmentHttpForbiddenError({
            message: "This route does not accept browser requests.",
          });
        }
        return yield* auth.authenticateMcpClient(request).pipe(
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, () =>
            Effect.fail(
              new EnvironmentHttpInternalServerError({
                message: "The session could not be checked.",
              }),
            ),
          ),
          Effect.flatMap((caller) => issuer.issue(caller, args.payload)),
          Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, () =>
            Effect.fail(
              new EnvironmentHttpUnauthorizedError({
                message: "Only a linked environment's session is accepted here.",
              }),
            ),
          ),
          Effect.catchTags({
            PeerClientPairingRefused: (error) =>
              Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message })),
          }),
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (cause) =>
            Effect.logError("Could not mint a client pairing for a linked environment.", {
              cause,
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  new EnvironmentHttpInternalServerError({
                    message: "The pairing could not be created.",
                  }),
                ),
              ),
            ),
          ),
        );
      }),
    );
  }),
);
