import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type LanAnswerInput, LanError, type LanUnblockInput } from "@t3tools/contracts/lan";
import type { PeerLinkError } from "@t3tools/contracts/peerLink";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerSettings from "../serverSettings.ts";
import { isPrivateNetworkAddress } from "../startupAccess.ts";
import * as LanBeacon from "./LanBeacon.ts";
import * as LanHandshake from "./LanHandshake.ts";
import * as LanIdentity from "./LanIdentity.ts";
import {
  BUSY,
  isFromServer,
  type LanHttpReply,
  type LanHttpRequest,
  REFUSED,
  UNREADABLE,
} from "./LanNetworkHttp.ts";
import {
  isSameKey,
  type LanNetworkLinks,
  type LanTarget,
  retryUnreachable,
} from "./LanNetworkLinks.ts";
import {
  ASK_LIFETIME,
  INTRODUCTION_LIFETIME,
  type IntroductionState,
  isBlocked,
  isFullPeer,
  isWithin,
  keyFor,
  type LanNetworkState,
  lowerAccess,
  prune,
  type RequestState,
  takeOpen,
  withEntries,
  withEntry,
} from "./LanNetworkState.ts";
import {
  LAN_CONTROL_PATHS,
  LAN_PATHS,
  LAN_PROTOCOL_VERSION,
  type LanAgreed,
  LanAgreedQuery,
  LanAskOpen,
  type LanAskOpened,
  LanAskReveal,
  LanAskStatusQuery,
  type LanAskStatusReply,
  LanAskWithdraw,
  LanComplete,
  type LanCompleted,
  LanForgotten,
  type LanHello,
  LanIntroduce,
  LanLinkOffer,
  LanPing,
} from "./LanProtocol.ts";

const v = LAN_PROTOCOL_VERSION;

const decodeOpen = Schema.decodeUnknownEffect(LanAskOpen);
const decodeReveal = Schema.decodeUnknownEffect(LanAskReveal);
const decodeStatusQuery = Schema.decodeUnknownEffect(LanAskStatusQuery);
const decodeWithdraw = Schema.decodeUnknownEffect(LanAskWithdraw);
const decodeAgreedQuery = Schema.decodeUnknownEffect(LanAgreedQuery);
const decodeComplete = Schema.decodeUnknownEffect(LanComplete);
const decodeIntroduce = Schema.decodeUnknownEffect(LanIntroduce);
const decodeLinkOffer = Schema.decodeUnknownEffect(LanLinkOffer);
const decodePing = Schema.decodeUnknownEffect(LanPing);
const decodeForgotten = Schema.decodeUnknownEffect(LanForgotten);

const ok = (body: unknown, after?: Effect.Effect<void>): LanHttpReply => ({
  status: 200,
  body,
  ...(after === undefined ? {} : { after }),
});
const ACKNOWLEDGED = ok({ v });

const storageError = (cause: unknown) => new LanError({ reason: "storage", cause });

const STATUS_OF = {
  opened: "waiting",
  pending: "waiting",
  allowed: "allowed",
  completed: "allowed",
  declined: "declined",
} as const satisfies Record<RequestState["phase"], LanAskStatusReply["status"]>;

/** The requests other machines send here, a person's answers, and what follows on the channel. */
export const make = Effect.fn("LanNetworkRequests.make")(function* (
  state: SubscriptionRef.SubscriptionRef<LanNetworkState>,
  links: LanNetworkLinks,
) {
  const beacon = yield* LanBeacon.LanBeacon;
  const identity = yield* LanIdentity.LanIdentity;
  const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const clock = yield* Clock.clockWith(Effect.succeed);
  const { self } = links;
  const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
  /** An administrator's lower ceiling holds for a full-access link as well. */
  const allowsFullAccess = maxRuntimeMode === undefined || maxRuntimeMode === "full-access";

  const current = () => SubscriptionRef.getUnsafe(state);

  /** The key for a connection that begins now. */
  const keyOf = (environmentId: EnvironmentId, use: "control" | "data") =>
    keyFor(current(), environmentId, use, clock.currentTimeMillisUnsafe());

  /** Moves one request on, or answers undefined when it is gone, late, or `when` refuses. */
  const advance = Effect.fnUntraced(function* (
    askId: string,
    when: (request: RequestState, now: number) => boolean,
    patch: (now: number) => Partial<RequestState>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    return yield* SubscriptionRef.modify(state, (before) => {
      const pruned = prune(before, now);
      const request = pruned.requests.get(askId);
      if (request === undefined || !when(request, now)) return [undefined, pruned];
      const next = { ...request, ...patch(now) };
      return [next, { ...pruned, requests: withEntry(pruned.requests, askId, next) }];
    });
  });

  const forgetRequest = (askId: string, when: (request: RequestState) => boolean) =>
    SubscriptionRef.update(state, (now) => ({
      ...now,
      requests: withEntries(now.requests, (request, id) => id !== askId || !when(request)),
    }));

  const hello = Effect.gen(function* () {
    const { label, os } = yield* links.presence;
    const publicKey = yield* identity.publicKey;
    return ok({ v, id: beacon.id, environmentId: self, label, os, publicKey } satisfies LanHello);
  });

  const open = Effect.fn("LanNetwork.receiveAsk")(function* (request: LanHttpRequest) {
    const body = yield* decodeOpen(request.body);
    const opened: LanAskOpened = {
      v,
      environmentId: self,
      publicKey: yield* identity.publicKey,
      // Fresh for every request: a repeated one would let somebody in between try codes for free.
      nonce: Base64Url.encode(yield* random.randomBytes(32)),
    };
    const id = Base64Url.encode(yield* random.randomBytes(16));
    const now = yield* Clock.currentTimeMillis;
    const refusal = yield* SubscriptionRef.modify(state, (before) =>
      takeOpen(before, { id, open: body, opened, address: request.address, now }),
    );
    if (refusal !== null) return refusal === "busy" ? BUSY : REFUSED;
    yield* links.pruneLater;
    return ok(opened);
  });

  /**
   * Only here does a request reach a person: its key is the one it committed to before ours. And
   * only here is a machine turned away that is blocked or has another request, by that key: until
   * now it could be anyone in its name.
   */
  const reveal = Effect.fn("LanNetwork.receiveReveal")(function* (request: LanHttpRequest) {
    const body = yield* decodeReveal(request.body);
    const waiting = current().requests.get(body.askId);
    if (waiting === undefined || waiting.phase !== "opened") return REFUSED;
    const holds =
      (yield* LanHandshake.commitmentHolds(waiting.open, body)) &&
      !isBlocked(current(), body.publicKey) &&
      ![...current().requests.values()].some(
        ({ phase, confirmed }) => phase !== "completed" && confirmed?.publicKey === body.publicKey,
      );
    const key = holds
      ? yield* identity.sharedKey(body.publicKey).pipe(Effect.option)
      : ({ _tag: "None" } as const);
    const isWaiting = (latest: RequestState) =>
      latest.id === waiting.id && latest.phase === "opened";
    if (key._tag === "None") {
      yield* forgetRequest(body.askId, isWaiting);
      return REFUSED;
    }
    const code = yield* LanHandshake.verificationCodeOf({
      open: waiting.open,
      opened: waiting.opened,
      reveal: body,
    });
    const linkedAs = yield* links.linkedAs(waiting.open.environmentId);
    const shown = yield* advance(body.askId, isWaiting, () => ({
      phase: "pending",
      code,
      linkedAs,
      confirmed: { publicKey: body.publicKey, key: key.value },
      endsAt: waiting.expiresAt,
    }));
    return shown === undefined ? REFUSED : ACKNOWLEDGED;
  });

  const status = Effect.fn("LanNetwork.receiveStatus")(function* (request: LanHttpRequest) {
    const { askId } = yield* decodeStatusQuery(request.body);
    yield* links.pruneNow;
    const found = current().requests.get(askId);
    return ok({
      v,
      status: found === undefined ? "expired" : STATUS_OF[found.phase],
    } satisfies LanAskStatusReply);
  });

  const withdraw = Effect.fn("LanNetwork.receiveWithdraw")(function* (request: LanHttpRequest) {
    const { askId } = yield* decodeWithdraw(request.body);
    // A declined one stays, or withdrawing would let the machine ask right away again.
    yield* forgetRequest(
      askId,
      ({ phase }) => phase === "opened" || phase === "pending" || phase === "allowed",
    );
    return ACKNOWLEDGED;
  });

  const refuseBecause = (cause: LanIdentity.LanIdentityError | PeerLinkError) =>
    Effect.logWarning("A request over the local network could not be taken", { cause }).pipe(
      Effect.as(REFUSED),
    );

  /** What anyone on the network may ask, over plain HTTP. */
  const fromStranger = Effect.fn("LanNetwork.receive")(
    function* (
      request: LanHttpRequest,
    ): Effect.fn.Return<
      LanHttpReply,
      Schema.SchemaError | LanIdentity.LanIdentityError | PeerLinkError,
      Digest.Digest
    > {
      if (!current().enabled || !isFromServer(request)) return REFUSED;
      switch (`${request.method} ${request.path}`) {
        case `GET ${LAN_PATHS.hello}`:
          return yield* hello;
        case `POST ${LAN_PATHS.ask}`:
          return yield* open(request);
        case `POST ${LAN_PATHS.reveal}`:
          return yield* reveal(request);
        case `POST ${LAN_PATHS.status}`:
          return yield* status(request);
        case `POST ${LAN_PATHS.withdraw}`:
          return yield* withdraw(request);
        default:
          return REFUSED;
      }
    },
    Effect.provideService(Digest.Digest, digest),
    Effect.catchTags({
      SchemaError: () => Effect.succeed(UNREADABLE),
      LanIdentityError: refuseBecause,
      PeerLinkError: refuseBecause,
    }),
  );

  /** The request a machine may finish: a person here allowed its key, and it has not run out. */
  const isAllowed =
    (from: EnvironmentId, provenKey: Uint8Array) => (request: RequestState, now: number) =>
      request.open.environmentId === from &&
      request.phase === "allowed" &&
      isSameKey(request.confirmed?.key, provenKey) &&
      now < request.expiresAt;

  const agreed = Effect.fn("LanNetwork.receiveAgreed")(function* (
    from: EnvironmentId,
    provenKey: Uint8Array,
    request: LanHttpRequest,
  ) {
    const { askId } = yield* decodeAgreedQuery(request.body);
    const found = yield* advance(askId, isAllowed(from, provenKey), () => ({}));
    if (found === undefined) return REFUSED;
    return ok({ v, access: found.access, backAccess: found.backAccess } satisfies LanAgreed);
  });

  /**
   * The asker's person confirmed the code too. Links back before it answers, so the asker is done
   * only once both directions work.
   */
  const complete = Effect.fn("LanNetwork.receiveComplete")(function* (
    from: EnvironmentId,
    provenKey: Uint8Array,
    request: LanHttpRequest,
  ) {
    const { askId, linkCode } = yield* decodeComplete(request.body);
    const found = yield* advance(
      askId,
      (latest, now) =>
        isAllowed(from, provenKey)(latest, now) &&
        (latest.backAccess === null) === (linkCode === null),
      (now) => ({
        phase: "completed",
        endsAt: now + Duration.toMillis(INTRODUCTION_LIFETIME),
      }),
    );
    if (found === undefined || found.confirmed === null) return REFUSED;
    const { access, backAccess, confirmed } = found;
    const { label, os, port } = found.open;
    // Gone once a person disconnects the machine, which this would otherwise undo.
    const wanted = Effect.sync(() => current().requests.get(askId)?.id === found.id);
    const code = yield* Effect.gen(function* () {
      const code = yield* links.mint(from, label, access, wanted);
      yield* links.admit(
        {
          environmentId: from,
          label,
          os,
          publicKey: confirmed.publicKey,
          address: request.address,
          port,
          access: backAccess,
          granted: access,
          introducedBy: null,
        },
        confirmed.key,
        wanted,
      );
      if (backAccess !== null && linkCode !== null) yield* links.link(from, linkCode, backAccess);
      return code;
    }).pipe(
      // The asker's call fails with this one, and it ends its own side.
      Effect.onError(() =>
        links.drop(from, { why: "failed" }).pipe(Effect.ignoreCause({ log: true })),
      ),
    );
    return ok({ v, linkCode: code, access, backAccess } satisfies LanCompleted);
  });

  /** Asked again right before each step that lets the machine in, as a person may act meanwhile. */
  const stillIntroduced = ({ machine, key }: IntroductionState) =>
    links
      .mayBeIntroduced(machine)
      .pipe(
        Effect.map(
          (allowed) => allowed && current().introductions.get(machine.environmentId)?.key === key,
        ),
      );

  /** Hands codes over with a machine introduced to both sides. Only the lower ID begins. */
  const exchange = Effect.fn("LanNetwork.exchange")(function* (environmentId: EnvironmentId) {
    const introduction = current().introductions.get(environmentId);
    if (introduction === undefined) return;
    const { machine, key, introducedBy } = introduction;
    const { label, os, publicKey, address, port, access } = machine;
    const target: LanTarget = { environmentId, key, addresses: [{ address, port }] };
    const wanted = stillIntroduced(introduction);
    yield* Effect.gen(function* () {
      const linkCode = yield* links.mint(environmentId, label, access, wanted);
      yield* SubscriptionRef.update(state, (now) =>
        now.introductions.get(environmentId) === introduction
          ? {
              ...now,
              introductions: withEntry(now.introductions, environmentId, {
                ...introduction,
                trusted: true,
              }),
            }
          : now,
      );
      const offer = yield* links
        .call(
          target,
          LAN_CONTROL_PATHS.link,
          { v, linkCode, access } satisfies LanLinkOffer,
          decodeLinkOffer,
        )
        .pipe(Effect.retry(retryUnreachable));
      yield* links.admit(
        {
          environmentId,
          label,
          os,
          publicKey,
          address,
          port,
          access,
          granted: access,
          introducedBy,
        },
        key,
        wanted,
      );
      yield* links.link(environmentId, offer.linkCode, access);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not connect to an introduced machine", {
          environmentId,
          cause,
        }).pipe(
          Effect.andThen(links.drop(environmentId, { why: "failed", tell: target, key })),
          Effect.ignoreCause({ log: true }),
        ),
      ),
    );
  });

  /**
   * A connected machine vouches for another. With full access both ways its word adds nothing to
   * what it can do here already. Otherwise it is enough only for what the person here saw and
   * allowed: a machine its request named, both ways, at no more access. `mayBeIntroduced` holds
   * for both.
   */
  const introduce = Effect.fn("LanNetwork.receiveIntroduce")(function* (
    from: EnvironmentId,
    provenKey: Uint8Array,
    request: LanHttpRequest,
  ) {
    const { askId, machine } = yield* decodeIntroduce(request.body);
    yield* links.pruneNow;
    const mayBeIntroduced = yield* links.mayBeIntroduced(machine);
    const { requests, peers, enabled } = current();
    const introducer = peers.get(from);
    const asked = requests.get(askId);
    const allowed =
      asked?.phase === "completed" &&
      asked.open.environmentId === from &&
      asked.backAccess !== null &&
      asked.members.some((member) => member.environmentId === machine.environmentId)
        ? asked.access
        : null;
    if (
      !enabled ||
      introducer === undefined ||
      !isSameKey(introducer.key, provenKey) ||
      !isWithin(
        machine.access,
        allowsFullAccess && isFullPeer(introducer) ? "full-access" : allowed,
      ) ||
      machine.environmentId === self ||
      machine.environmentId === from ||
      !isPrivateNetworkAddress(machine.address) ||
      !mayBeIntroduced
    ) {
      return REFUSED;
    }
    if (peers.has(machine.environmentId)) return ACKNOWLEDGED;
    // Two askers may introduce the same pair; the first one's exchange must not be restarted.
    const earlier = current().introductions.get(machine.environmentId);
    if (earlier !== undefined) {
      return earlier.machine.publicKey === machine.publicKey ? ACKNOWLEDGED : REFUSED;
    }
    const key = yield* identity.sharedKey(machine.publicKey);
    const now = yield* Clock.currentTimeMillis;
    yield* SubscriptionRef.update(state, (before) => ({
      ...before,
      introductions: withEntry(before.introductions, machine.environmentId, {
        machine,
        key,
        introducedBy: introducer.record.label,
        trusted: false,
        endsAt: now + Duration.toMillis(ASK_LIFETIME),
      }),
    }));
    return ok({ v }, self < machine.environmentId ? exchange(machine.environmentId) : undefined);
  });

  const link = Effect.fn("LanNetwork.receiveLink")(function* (
    from: EnvironmentId,
    provenKey: Uint8Array,
    request: LanHttpRequest,
  ) {
    const offer = yield* decodeLinkOffer(request.body);
    yield* links.pruneNow;
    const introduction = current().introductions.get(from);
    if (
      introduction === undefined ||
      !isSameKey(introduction.key, provenKey) ||
      offer.access !== introduction.machine.access
    ) {
      return REFUSED;
    }
    const { machine, key, introducedBy } = introduction;
    const { label, os, publicKey, port, access } = machine;
    const address = request.address;
    const wanted = stillIntroduced(introduction);
    const linkCode = yield* links.mint(from, label, access, wanted);
    yield* links.admit(
      {
        environmentId: from,
        label,
        os,
        publicKey,
        address,
        port,
        access,
        granted: access,
        introducedBy,
      },
      key,
      wanted,
    );
    return ok(
      { v, linkCode, access } satisfies LanLinkOffer,
      links.linkBack(
        { environmentId: from, key, addresses: [{ address, port }] },
        offer.linkCode,
        access,
      ),
    );
  });

  const ping = Effect.fn("LanNetwork.receivePing")(function* (
    from: EnvironmentId,
    request: LanHttpRequest,
  ) {
    const { port } = yield* decodePing(request.body);
    const answer = yield* links.heard(from, { address: request.address, port });
    return answer === undefined ? REFUSED : ok(answer);
  });

  const forgotten = Effect.fn("LanNetwork.receiveForget")(function* (
    from: EnvironmentId,
    key: Uint8Array,
    request: LanHttpRequest,
  ) {
    yield* decodeForgotten(request.body);
    // Not told back, and only after the answer went out, since this ends the connection.
    return ok(
      { v },
      links.drop(from, { why: "left", key }).pipe(Effect.ignoreCause({ log: true })),
    );
  });

  /** What a machine may ask that proved it holds `key`, which was kept for `from` then. */
  const fromMachine =
    (from: EnvironmentId, key: Uint8Array) =>
    (request: LanHttpRequest): Effect.Effect<LanHttpReply> =>
      Effect.gen(function* () {
        switch (`${request.method} ${request.path}`) {
          case `POST ${LAN_CONTROL_PATHS.agreed}`:
            return yield* agreed(from, key, request);
          case `POST ${LAN_CONTROL_PATHS.complete}`:
            return yield* complete(from, key, request);
          case `POST ${LAN_CONTROL_PATHS.introduce}`:
            return yield* introduce(from, key, request);
          case `POST ${LAN_CONTROL_PATHS.link}`:
            return yield* link(from, key, request);
          case `POST ${LAN_CONTROL_PATHS.ping}`:
            return yield* ping(from, request);
          case `POST ${LAN_CONTROL_PATHS.forget}`:
            return yield* forgotten(from, key, request);
          default:
            return REFUSED;
        }
      }).pipe(
        Effect.catchTags({
          SchemaError: () => Effect.succeed(UNREADABLE),
        }),
        Effect.catch((cause) =>
          Effect.logWarning("A connected machine's request failed here", {
            environmentId: from,
            cause,
          }).pipe(Effect.as<LanHttpReply>({ status: 500, body: { error: "failed" } })),
        ),
      );

  const answer = Effect.fn("LanNetwork.answer")(function* ({ requestId, answer }: LanAnswerInput) {
    const now = yield* Clock.currentTimeMillis;
    const found = [...current().requests.values()].find(({ id }) => id === requestId);
    if (found === undefined) return yield* new LanError({ reason: "not_found" });
    if (now >= found.expiresAt) return yield* new LanError({ reason: "expired" });
    const { askId, access, backAccess } = found.open;
    if (answer.type === "allow") {
      const allowed = yield* advance(
        askId,
        ({ id, phase }) => id === requestId && phase === "pending",
        () => ({
          phase: "allowed",
          access: lowerAccess(answer.access, access),
          backAccess: isWithin(answer.backAccess, backAccess) ? answer.backAccess : backAccess,
        }),
      );
      if (allowed?.confirmed) {
        yield* links.replace(allowed.open.environmentId, allowed.confirmed.publicKey);
      } else if (found.phase !== "allowed") {
        return yield* new LanError({ reason: "not_found" });
      }
      // A second client may answer the same way a moment later, which changes nothing.
      return;
    }
    const declined = yield* advance(
      askId,
      ({ id, phase }) => id === requestId && (phase === "pending" || phase === "allowed"),
      () => ({ phase: "declined" }),
    );
    if (declined === undefined) return yield* new LanError({ reason: "not_found" });
    if (answer.type === "block" && declined.confirmed !== null) {
      yield* links
        .block({
          publicKey: declined.confirmed.publicKey,
          environmentId: declined.open.environmentId,
          label: declined.open.label,
          refusedAt: DateTime.makeUnsafe(now),
        })
        .pipe(Effect.mapError(storageError));
    }
  });

  const unblock = ({ environmentId }: LanUnblockInput) =>
    links.unblock(environmentId).pipe(Effect.mapError(storageError));

  return { keyOf, fromStranger, fromMachine, answer, unblock };
});
