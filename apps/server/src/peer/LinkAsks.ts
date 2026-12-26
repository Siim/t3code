import { connectDeviceVerificationCode, splitLinkCode } from "@t3tools/contracts/auth";
import { EnvironmentHttpForbiddenError } from "@t3tools/contracts/environmentConnectHttp";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import {
  type PeerLinkAskBack,
  type PeerLinkAskInput,
  type PeerLinkAskOpen,
  type PeerLinkAskOpened,
  type PeerLinkAskReveal,
  type PeerLinkAskState,
  type PeerLinkBackInput,
  PeerLinkError,
} from "@t3tools/contracts/peerLink";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { loadIdentity } from "../encryptedConnections.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "./PeerLinks.ts";

/**
 * Linking with an approval on the other machine instead of a code from there. Nobody can tell
 * who answers on a local network, so both machines show a code made from the key the asker was
 * given and from random parts of both, and people compare it. Someone in between has another key.
 * Each side commits to its part before it sees the other's, so nobody can search for a match.
 */
export class LinkAsks extends Context.Service<
  LinkAsks,
  {
    /** Asks `url`, and tells what both show, then the pairing code once someone there approved. */
    readonly ask: (input: PeerLinkAskInput) => Stream.Stream<PeerLinkAskState, PeerLinkError>;
    /** Lets the machine that approved link back here. Only after the user compared the codes. */
    readonly linkBack: (input: PeerLinkBackInput) => Effect.Effect<void, PeerLinkError>;
    // The asked side. `from` is the address the request came from.
    readonly open: (
      input: PeerLinkAskOpen,
      from: string,
    ) => Effect.Effect<PeerLinkAskOpened, EnvironmentHttpForbiddenError>;
    /** Waits for someone here to approve, for as long as the asker does. */
    readonly reveal: (
      input: PeerLinkAskReveal,
      from: string,
    ) => Effect.Effect<
      { readonly pairingCode: string },
      EnvironmentHttpForbiddenError | EnvironmentAuth.ServerAuthInternalError
    >;
    readonly back: (
      input: PeerLinkAskBack,
      from: string,
    ) => Effect.Effect<void, EnvironmentHttpForbiddenError>;
  }
>()("t3/peer/LinkAsks") {}

const AskApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);

/** Anyone on the network can ask, so only so many are taken, and one nobody follows up goes soon. */
const MAX_ASKS = 32;
const MAX_ASKS_FROM_ONE = 8;
const REVEAL_WITHIN_MS = 15_000;
/** One that was shown still counts this long, however it ended, and a denial holds this long. */
const KEEP_MS = 10 * 60_000;

interface Ask extends PeerLinkAskOpen {
  readonly nonce: string;
  readonly pin: string;
  readonly from: string;
  readonly state: "opened" | "shown" | "denied" | "approved" | "done";
  readonly expiresAt: number;
}

const refused = (message: string) => Effect.fail(new EnvironmentHttpForbiddenError({ message }));

const make = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const config = yield* ServerConfig.ServerConfig;
  const digest = yield* Digest.Digest;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const grants = yield* PairingGrantStore.PairingGrantStore;
  const links = yield* PeerLinks.PeerLinks;
  const random = yield* SecureRandom.SecureRandom;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const asks = new Map<string, Ask>();

  const randomText = random.randomBytes(32).pipe(Effect.map(Base64Url.encode), Effect.orDie);
  const hash = (text: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(text))
      .pipe(Effect.map(Base64Url.encode), Effect.orDie);
  const verificationCodeOf = (
    { name, access }: Pick<PeerLinkAskOpen, "name" | "access">,
    { nonce, pin }: Pick<PeerLinkAskOpened, "nonce" | "pin">,
    secret: string,
  ) =>
    hash(JSON.stringify([pin, nonce, secret, name, access])).pipe(
      Effect.map(connectDeviceVerificationCode),
    );
  const clientFor = (address: string) =>
    HttpApiClient.make(AskApi, { baseUrl: new URL(address).origin }).pipe(
      Effect.provideService(HttpClient.HttpClient, links.httpClientFor(address)),
    );
  const failed = (message: string) => () => new PeerLinkError({ reason: "unreachable", message });

  const ask: LinkAsks["Service"]["ask"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        if (links.disabled !== undefined) {
          return yield* new PeerLinkError({ reason: "disabled", message: links.disabled });
        }
        const secret = yield* randomText;
        const commitment = yield* hash(secret);
        const { label } = yield* environment.getDescriptor;
        const name = label
          .slice(0, 40)
          .replace(/[\p{C}\p{Z}]+/gu, " ")
          .trim();
        const request = { name, access: input.access };
        const { id, nonce, pin } = yield* clientFor(input.url).pipe(
          Effect.flatMap((client) =>
            client.peerLink.askOpen({ payload: { ...request, commitment } }),
          ),
          Effect.timeout("10 seconds"),
          Effect.mapError(failed("That machine does not take requests to link right now.")),
        );
        const address = yield* PeerLinks.peerAddress(input.url, pin);
        const verificationCode = yield* verificationCodeOf(request, { nonce, pin }, secret);
        const approved = clientFor(address).pipe(
          Effect.flatMap((client) => client.peerLink.askReveal({ payload: { id, secret } })),
          Effect.mapError(failed("The link was not approved there.")),
          Effect.map(({ pairingCode }) => ({
            verificationCode,
            pairingCode: `${splitLinkCode(pairingCode).code}.${pin}`,
            ticket: `${id}.${secret}.${pin}`,
          })),
        );
        return Stream.concat(Stream.make({ verificationCode }), Stream.fromEffect(approved));
      }).pipe(Effect.withSpan("LinkAsks.ask")),
    );

  const linkBack: LinkAsks["Service"]["linkBack"] = Effect.fn("LinkAsks.linkBack")(
    function* ({ url, access, ticket }) {
      const [id = "", secret = "", pin] = ticket.split(".");
      const { credential: pairingCode } = yield* auth.issuePairingCredential({
        access,
        purpose: "peer-link",
        label: "Link back",
      });
      const client = yield* clientFor(yield* PeerLinks.peerAddress(url, pin));
      yield* client.peerLink.askBack({ payload: { id, secret, port: config.port, pairingCode } });
    },
    Effect.mapError((cause) =>
      failed(
        cause._tag === "EnvironmentHttpForbiddenError" || cause._tag === "PeerLinkError"
          ? cause.message
          : "The other machine could not link back.",
      )(),
    ),
  );

  const isDenied = (from: string) =>
    [...asks.values()].some((ask) => ask.from === from && ask.state === "denied");

  /** Moves an ask on in one step, so it leaves each state once. Undefined when it cannot. */
  const advance = Effect.fnUntraced(function* (
    { id, secret }: PeerLinkAskReveal,
    before: Ask["state"],
    after: Ask["state"],
  ) {
    const commitment = yield* hash(secret);
    const now = yield* Clock.currentTimeMillis;
    const asked = asks.get(id);
    if (asked?.state !== before || asked.expiresAt <= now || asked.commitment !== commitment) {
      return undefined;
    }
    asks.set(id, { ...asked, state: after, expiresAt: now + KEEP_MS });
    return asked;
  });

  const open: LinkAsks["Service"]["open"] = Effect.fn("LinkAsks.open")(function* (input, from) {
    const identity = yield* loadIdentity.pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    );
    const id = yield* randomText;
    const nonce = yield* randomText;
    const now = yield* Clock.currentTimeMillis;
    // From here on in one step, or many at once would each find room.
    for (const [old, { expiresAt }] of asks) if (expiresAt <= now) asks.delete(old);
    const fromOne = [...asks.values()].filter((ask) => ask.from === from).length;
    if (
      links.disabled !== undefined ||
      identity === undefined ||
      asks.size >= MAX_ASKS ||
      fromOne >= MAX_ASKS_FROM_ONE ||
      isDenied(from)
    ) {
      return yield* refused("This machine does not take requests to link right now.");
    }
    const opened = { id, nonce, pin: identity.pin };
    const expiresAt = now + REVEAL_WITHIN_MS;
    asks.set(id, { ...input, ...opened, from, state: "opened", expiresAt });
    return opened;
  });

  const reveal: LinkAsks["Service"]["reveal"] = Effect.fn("LinkAsks.reveal")(
    function* (input, from) {
      const asked = isDenied(from) ? undefined : yield* advance(input, "opened", "shown");
      if (asked === undefined) return yield* refused("This request to link is no longer open.");
      const { name, access } = asked;
      const approved = yield* grants.requestLinkApproval({
        verificationCode: yield* verificationCodeOf(asked, asked, input.secret),
        client: { label: name, deviceType: "desktop", ipAddress: from },
        linkAccess: access,
      });
      if (!approved) {
        if (approved === false) yield* advance(input, "shown", "denied");
        return yield* refused("Nobody approved the link.");
      }
      yield* advance(input, "shown", "approved");
      const issued = yield* auth
        .issuePairingCredential({ access, purpose: "peer-link", label: `Link · ${name}` })
        .pipe(Effect.catchTags({ ManagedPolicyRefusedError: ({ message }) => refused(message) }));
      return { pairingCode: issued.credential };
    },
  );

  const back: LinkAsks["Service"]["back"] = Effect.fn("LinkAsks.back")(function* (input, from) {
    const asked = yield* advance(input, "approved", "done");
    if (asked === undefined) {
      return yield* refused("This machine did not approve a link to answer.");
    }
    yield* links
      .linkUnlessLinked({
        url: `http://${from}:${input.port}`,
        pairingCode: input.pairingCode,
        access: asked.access,
      })
      .pipe(Effect.catch((error) => refused(error.message)));
  });

  return LinkAsks.of({ ask, linkBack, open, reveal, back });
});

export const layer = Layer.effect(LinkAsks, make);
