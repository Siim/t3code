import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthStandardClientScopes, MCP_PEER_LINK_SOFTWARE_ID } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkClientPairingRequest } from "@t3tools/contracts/peerLink";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerClientPairing from "../peer/PeerClientPairing.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LanPeerSessions from "./LanPeerSessions.ts";

const URLS = { issuer: "http://127.0.0.1:3773", resource: "http://127.0.0.1:3773/mcp" };
const REDIRECT = "http://127.0.0.1/t3code-peer-link";
const VERIFIER = "a".repeat(43) + "-verifier-for-tests";
const CHALLENGE = "DeB41nTVkPwpbbYecrnqtVq7VXLezustdHAK4SWt13c";
const APP = { deviceType: "desktop" } as const;
const BOX = {
  environmentId: EnvironmentId.make("box"),
  label: "Box",
  access: "full-access",
} as const;
const MINI = { ...BOX, environmentId: EnvironmentId.make("mini") };

const requestWith = (headers: Record<string, string> = {}) =>
  HttpServerRequest.fromWeb(new Request(URLS.resource, { method: "POST", headers }));

/** What outlives a restart: the database, the secrets and the configuration. */
const layerDisk = Layer.mergeAll(Sqlite.layerMemory, ServerSecretStore.layer).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-lan-sessions-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** One run of the server on that disk. */
const start = Layer.mergeAll(
  LanPeerSessions.layer,
  McpOAuth.layer,
  PeerClientPairing.layerIssuer,
).pipe(
  Layer.provideMerge(EnvironmentAuth.layer),
  Layer.provide(Layer.mergeAll(ManagedPolicy.layerTest(), ServerSettings.layerTest())),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.fresh,
  Layer.build,
  Effect.map((context) => {
    const auth = Context.get(context, EnvironmentAuth.EnvironmentAuth);
    const oauth = Context.get(context, McpOAuth.McpOAuth);
    const issuer = Context.get(context, PeerClientPairing.PeerClientPairingIssuer);

    /** Spends `code` as the other machine would, up to the exchange for a session. */
    const approve = Effect.fn(function* (code: string) {
      const client = yield* oauth.register({
        client_name: "T3 Code · Renamed since",
        redirect_uris: [REDIRECT],
        software_id: MCP_PEER_LINK_SOFTWARE_ID,
      });
      const authorization = yield* oauth.validateAuthorization({
        urls: URLS,
        request: {
          response_type: "code",
          client_id: client.clientId,
          redirect_uri: REDIRECT,
          code_challenge: CHALLENGE,
          code_challenge_method: "S256",
          resource: URLS.resource,
        },
      });
      const redirect = yield* oauth.approve({
        request: requestWith(),
        authorization,
        decision: { _tag: "pairing-code", access: "full-access", code },
      });
      const exchange = oauth.exchangeCode({
        request: requestWith(),
        urls: URLS,
        token: {
          grant_type: "authorization_code",
          code: Redacted.make(new URL(redirect).searchParams.get("code")!),
          redirect_uri: REDIRECT,
          client_id: client.clientId,
          code_verifier: Redacted.make(VERIFIER),
          resource: URLS.resource,
        },
      });
      return { exchange };
    });

    return {
      auth,
      approve,
      sessions: Context.get(context, LanPeerSessions.LanPeerSessions),
      store: Context.get(context, SessionStore.SessionStore),
      /** A code for an app of the machine that holds `linkToken`, or for another machine's link. */
      codeThrough: (
        linkToken: string,
        clientLabel: string,
        link?: PeerLinkClientPairingRequest["link"],
      ) =>
        auth.authenticateMcpClient(requestWith({ authorization: `Bearer ${linkToken}` })).pipe(
          Effect.flatMap((caller) =>
            issuer.issue(caller, {
              scopes: AuthStandardClientScopes,
              clientLabel,
              ...(link === undefined ? {} : { link }),
            }),
          ),
          Effect.map(({ credential }) => credential),
        ),
      /** The apps signed in here through any link. */
      apps: auth
        .listSessions()
        .pipe(
          Effect.map((sessions) =>
            sessions.flatMap(({ sessionId, client }) =>
              client.label?.includes(" · via ") === true
                ? [{ sessionId, name: client.label.split(" · via ")[0]! }]
                : [],
            ),
          ),
        ),
      signIn: (code: string) =>
        approve(code).pipe(
          Effect.flatMap(({ exchange }) => exchange),
          Effect.map((issued) => issued.access_token),
        ),
      accepts: (token: string) =>
        auth
          .authenticateMcpClient(requestWith({ authorization: `Bearer ${token}` }))
          .pipe(
            Effect.as(true),
            Effect.catchTags({ ServerAuthInvalidCredentialError: () => Effect.succeed(false) }),
          ),
    };
  }),
);

it.effect("ends all that one machine was given, after a restart, and nothing of another's", () =>
  Effect.gen(function* () {
    const before = yield* start;
    const boxToken = yield* before.signIn(yield* before.sessions.mintLinkCode(BOX));
    const miniToken = yield* before.signIn(yield* before.sessions.mintLinkCode(MINI));
    const linkedByHand = yield* before.auth.issuePairingCredential({
      access: "full-access",
      purpose: "peer-link",
    });
    const handToken = yield* before.signIn(linkedByHand.credential);

    const after = yield* start;
    expect(yield* after.accepts(boxToken)).toBe(true);
    const unused = yield* after.sessions.mintLinkCode(BOX);
    const underWay = yield* after.approve(yield* after.sessions.mintLinkCode(BOX));
    yield* after.sessions.revoke(BOX.environmentId);

    expect(yield* after.accepts(boxToken)).toBe(false);
    expect(yield* after.approve(unused).pipe(Effect.flip)).toMatchObject({
      _tag: "ServerAuthMcpApprovalCodeError",
    });
    // Its code was spent before the revoke, but the session was not issued yet.
    expect(yield* underWay.exchange.pipe(Effect.flip)).toMatchObject({ error: "invalid_grant" });
    expect(yield* after.accepts(miniToken)).toBe(true);
    expect(yield* after.accepts(handToken)).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(layerDisk)),
);

it.effect("ends whatever came of a machine's link: its apps, their codes and further links", () =>
  Effect.gen(function* () {
    const before = yield* start;
    const { auth, codeThrough } = before;
    const box = yield* before.signIn(yield* before.sessions.mintLinkCode(BOX));
    yield* auth.createBrowserSession(yield* codeThrough(box, "Cookie"), APP);
    yield* auth.exchangeBootstrapCredentialForAccessToken(
      yield* codeThrough(box, "Bearer"),
      undefined,
      APP,
    );
    yield* auth.exchangeBootstrapCredentialForAccessToken(
      yield* codeThrough(box, "Proof key"),
      undefined,
      APP,
      { proofKeyThumbprint: "proof-key" },
    );
    const third = yield* before.signIn(
      yield* codeThrough(box, "Cookie", { access: "full-access" }),
    );
    yield* auth.createBrowserSession(yield* codeThrough(third, "Third machine's"), APP);

    const mini = yield* before.signIn(yield* before.sessions.mintLinkCode(MINI));
    yield* auth.createBrowserSession(yield* codeThrough(mini, "Mini's"), APP);
    const byHand = yield* auth.issuePairingCredential({
      access: "full-access",
      purpose: "peer-link",
    });
    const hand = yield* before.signIn(byHand.credential);
    yield* auth.createBrowserSession(yield* codeThrough(hand, "Linked by hand"), APP);

    const after = yield* start;
    const unused = yield* after.codeThrough(box, "Unused");
    const open = (yield* after.apps).find(({ name }) => name === "Cookie")!;
    const socketClosed = yield* after.store
      .awaitInvalidation(open.sessionId)
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* after.sessions.revoke(BOX.environmentId);

    expect((yield* after.apps).map(({ name }) => name).sort()).toEqual([
      "Linked by hand",
      "Mini's",
    ]);
    yield* Fiber.join(socketClosed);
    expect(yield* after.accepts(third)).toBe(false);
    expect(yield* after.auth.createBrowserSession(unused, APP).pipe(Effect.flip)).toMatchObject({
      _tag: "ServerAuthInvalidCredentialError",
    });
  }).pipe(Effect.scoped, Effect.provide(layerDisk)),
);
