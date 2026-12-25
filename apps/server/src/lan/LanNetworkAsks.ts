import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  LAN_MAX_MACHINES,
  type LanAskFailure,
  type LanAskInput,
  type LanCancelInput,
  LanError,
  type LanFinishInput,
} from "@t3tools/contracts/lan";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { withoutParentSpan } from "../serverActivation.ts";
import * as LanHandshake from "./LanHandshake.ts";
import * as LanIdentity from "./LanIdentity.ts";
import { CallStranger } from "./LanNetworkHttp.ts";
import { type LanNetworkLinks, retryUnreachable } from "./LanNetworkLinks.ts";
import {
  ASK_LIFETIME,
  type AskState,
  INTRODUCTION_LIFETIME,
  isBlocked,
  isFullPeer,
  isOpenAsk,
  isWithin,
  type LanNetworkState,
  lowerAccess,
  machinesOf,
  pairOf,
  patchAsk,
  prune,
  withEntries,
  withEntry,
} from "./LanNetworkState.ts";
import {
  LAN_CONTROL_PATHS,
  LAN_PATHS,
  LAN_PROTOCOL_VERSION,
  LanAcknowledged,
  LanAgreed,
  type LanAskOpen,
  LanAskOpened,
  type LanAskReveal,
  LanAskStatusReply,
  LanCompleted,
  type LanIntroduce,
} from "./LanProtocol.ts";

const POLL_INTERVAL = "2 seconds";
/** The other side links back before it answers, which takes several calls to this one. */
const COMPLETE_TIMEOUT = "30 seconds";
const v = LAN_PROTOCOL_VERSION;

const decodeOpened = Schema.decodeUnknownEffect(LanAskOpened);
const decodeAcknowledged = Schema.decodeUnknownEffect(LanAcknowledged);
const decodeStatus = Schema.decodeUnknownEffect(LanAskStatusReply);
const decodeAgreed = Schema.decodeUnknownEffect(LanAgreed);
const decodeCompleted = Schema.decodeUnknownEffect(LanCompleted);

/** How one ask ended, for the person who sent it. */
class AskFailed extends Schema.TaggedError<AskFailed>()("LanAskFailed", {
  failure: Schema.Literals([
    "unreachable",
    "busy",
    "refused",
    "incompatible",
    "identity",
    "link_failed",
  ] satisfies ReadonlyArray<LanAskFailure>),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return `Connecting to a machine on the local network failed (${this.failure}).`;
  }
}

const failedAs = (failure: LanAskFailure) => (cause: unknown) => new AskFailed({ failure, cause });

/** The requests this environment sends: codes, waiting, finishing, and introducing the group. */
export const make = Effect.fn("LanNetworkAsks.make")(function* (
  state: SubscriptionRef.SubscriptionRef<LanNetworkState>,
  links: LanNetworkLinks,
) {
  const identity = yield* LanIdentity.LanIdentity;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const callStranger = yield* CallStranger;
  const running = yield* FiberMap.make<string>();
  const { self } = links;

  const current = () => SubscriptionRef.getUnsafe(state);
  const randomToken = (bytes: number) =>
    random.randomBytes(bytes).pipe(Effect.map(Base64Url.encode));
  const storageError = (cause: unknown) => new LanError({ reason: "storage", cause });

  /** Frees the slot an ask holds on the other machine. Best effort: it runs out there anyway. */
  const withdraw = (ask: AskState) =>
    callStranger({ target: ask.target, path: LAN_PATHS.withdraw, body: { v, askId: ask.id } }).pipe(
      Effect.ignore,
      links.inBackground,
      Effect.asVoid,
    );

  const pollOnce = Effect.fnUntraced(function* (ask: AskState) {
    if (current().asks.get(ask.id)?.status !== "waiting") return true;
    const reply = yield* callStranger({
      target: ask.target,
      path: LAN_PATHS.status,
      body: { v, askId: ask.id },
    }).pipe(Effect.flatMap(decodeStatus), Effect.option);
    // A lost answer is asked for again; the ask runs out by itself.
    if (reply._tag === "None" || reply.value.status === "waiting") return false;
    const { status } = reply.value;
    yield* SubscriptionRef.update(state, (now) =>
      patchAsk(now, ask.id, { status }, (latest) => latest.status === "waiting"),
    );
    return true;
  });

  /** One attempt per ask: a second `opened` would give somebody in between a second guess. */
  const run = Effect.fn("LanNetwork.runAsk")(
    function* (ask: AskState, unsigned: Omit<LanAskOpen, "commitment">, publicKey: string) {
      const nonce = yield* randomToken(32);
      const commitment = yield* LanHandshake.commitmentOf(unsigned, { publicKey, nonce });
      const open: LanAskOpen = { ...unsigned, commitment };
      const opened = yield* callStranger({
        target: ask.target,
        path: LAN_PATHS.ask,
        body: open,
      }).pipe(
        Effect.mapError((cause) => new AskFailed({ failure: cause.reason, cause })),
        Effect.flatMap((reply) =>
          decodeOpened(reply).pipe(Effect.mapError(failedAs("incompatible"))),
        ),
      );
      if (opened.environmentId !== ask.environmentId) {
        return yield* new AskFailed({ failure: "identity" });
      }
      if (isBlocked(current(), opened.publicKey)) {
        return yield* new AskFailed({ failure: "refused" });
      }
      const key = yield* identity
        .sharedKey(opened.publicKey)
        .pipe(Effect.mapError(failedAs("incompatible")));
      const reveal: LanAskReveal = { v, askId: ask.id, publicKey, nonce };
      yield* callStranger({ target: ask.target, path: LAN_PATHS.reveal, body: reveal }).pipe(
        Effect.mapError((cause) => new AskFailed({ failure: cause.reason, cause })),
        Effect.flatMap((reply) =>
          decodeAcknowledged(reply).pipe(Effect.mapError(failedAs("incompatible"))),
        ),
      );
      const code = yield* LanHandshake.verificationCodeOf({ open, opened, reveal });
      const linkedAs = yield* links
        .linkedAs(ask.environmentId)
        .pipe(Effect.mapError(failedAs("link_failed")));
      yield* SubscriptionRef.update(state, (now) =>
        patchAsk(
          now,
          ask.id,
          { status: "waiting", code, linkedAs, confirmed: { publicKey: opened.publicKey, key } },
          (latest) => latest.status === "connecting",
        ),
      );
      yield* pollOnce(ask).pipe(
        Effect.delay(POLL_INTERVAL),
        Effect.repeat({ until: (ended) => ended }),
      );
    },
    Effect.provideService(Digest.Digest, digest),
    (effect, ask) =>
      effect.pipe(
        Effect.catchTags({
          LanAskFailed: (error) =>
            Effect.logDebug("A local network request failed", { cause: error }).pipe(
              Effect.andThen(
                SubscriptionRef.update(state, (now) =>
                  patchAsk(now, ask.id, { status: "failed", failure: error.failure }, isOpenAsk),
                ),
              ),
              Effect.andThen(withdraw(ask)),
            ),
        }),
      ),
  );

  const ask = Effect.fn("LanNetwork.ask")(function* (input: LanAskInput) {
    const { port } = current();
    if (!current().enabled || port === null) return yield* new LanError({ reason: "disabled" });
    const { label, os } = yield* links.presence;
    const publicKey = yield* identity.publicKey.pipe(Effect.mapError(storageError));
    const group = yield* randomToken(16);
    const ids = yield* Effect.forEach([...new Set(input.machineIds)], (machineId) =>
      randomToken(16).pipe(Effect.map((id) => ({ id, machineId }))),
    );
    const now = yield* Clock.currentTimeMillis;
    const { found, started, standing } = yield* SubscriptionRef.modify(state, (before) => {
      const pruned = prune(before, now);
      const machines = new Map(machinesOf(pruned, self).map((machine) => [machine.id, machine]));
      const asked = ids.flatMap(({ id, machineId }) => {
        const machine = machines.get(machineId);
        return machine === undefined ? [] : [{ id, machine }];
      });
      const busy = new Set(
        [...pruned.asks.values()]
          .filter((other) => isOpenAsk(other) || other.status === "finishing")
          .map((other) => other.environmentId),
      );
      const started = asked
        .filter(({ machine }) => !machine.connected && !busy.has(machine.environmentId))
        .map(({ id, machine }): AskState => ({
          id,
          machineId: machine.id,
          environmentId: machine.environmentId,
          label: machine.label,
          os: machine.os,
          status: "connecting",
          code: null,
          access: input.access,
          backAccess: input.backAccess,
          failure: null,
          expiresAt: DateTime.makeUnsafe(now + Duration.toMillis(ASK_LIFETIME)),
          target: machine.target,
          offered: input.backAccess,
          group,
          confirmed: null,
          linkedAs: null,
          trusted: false,
        }));
      const renewed = new Set(started.map((ask) => ask.environmentId));
      // With full access both ways the machines asked join everything connected here like that.
      const standing =
        input.access === "full-access" && input.backAccess === "full-access"
          ? [...pruned.peers.values()]
              .filter((peer) => isFullPeer(peer) && !renewed.has(peer.record.environmentId))
              .map(({ record: { environmentId, label } }) => ({ environmentId, label }))
              // An ask also names the others started with it.
              .slice(0, LAN_MAX_MACHINES + 1 - started.length)
          : [];
      return [
        { found: asked.length > 0, started, standing },
        {
          ...pruned,
          asks: new Map([
            ...[...pruned.asks].filter(([, other]) => !renewed.has(other.environmentId)),
            ...started.map((ask) => [ask.id, ask] as const),
          ]),
          groups: withEntry(pruned.groups, group, {
            endsAt: now + Duration.toMillis(INTRODUCTION_LIFETIME),
            joined: new Map(),
            introduced: new Set<string>(),
            standing: standing.map(({ environmentId }) => environmentId),
          }),
        },
      ];
    });
    if (!found) return yield* new LanError({ reason: "not_found" });
    for (const ask of started) {
      const members =
        input.backAccess === null
          ? []
          : [
              ...started
                .filter((other) => other.id !== ask.id)
                .map(({ environmentId, label }) => ({ environmentId, label })),
              ...standing,
            ];
      yield* FiberMap.run(
        running,
        ask.id,
        withoutParentSpan(
          run(
            ask,
            {
              v,
              askId: ask.id,
              environmentId: self,
              label,
              os,
              port,
              access: input.access,
              backAccess: input.backAccess,
              members,
            },
            publicKey,
          ),
        ),
      );
    }
    yield* links.pruneLater;
  });

  const connect = Effect.fn("LanNetwork.connect")(function* (ask: AskState) {
    const { environmentId, label, os, confirmed } = ask;
    if (confirmed === null) return yield* new AskFailed({ failure: "identity" });
    const known = current().peers.get(environmentId);
    if (known?.reachable === true && known.record.publicKey === confirmed.publicKey) {
      yield* withdraw(ask);
      return undefined;
    }
    yield* links.replace(environmentId, confirmed.publicKey);
    const target = { environmentId, key: confirmed.key, addresses: [ask.target] };
    const agreed = yield* links
      .call(target, LAN_CONTROL_PATHS.agreed, { v, askId: ask.id }, decodeAgreed)
      .pipe(
        Effect.retry(retryUnreachable),
        Effect.mapError(
          (cause) =>
            new AskFailed({
              failure: cause.reason === "listen" ? "unreachable" : cause.reason,
              cause,
            }),
        ),
      );
    if (!isWithin(agreed.backAccess, ask.offered)) {
      return yield* new AskFailed({ failure: "link_failed" });
    }
    const { access, backAccess } = agreed;
    yield* SubscriptionRef.update(state, (now) =>
      patchAsk(now, ask.id, { access, backAccess, trusted: backAccess !== null }),
    );
    // No longer so once a person disconnects the machine, which this would otherwise undo.
    const wanted = Effect.sync(() => current().asks.get(ask.id)?.status === "finishing");
    yield* Effect.gen(function* () {
      const linkCode =
        backAccess === null ? null : yield* links.mint(environmentId, label, backAccess, wanted);
      // Not repeated: the other side may have used the code already, and it just answered `agreed`.
      const completed = yield* links.call(
        target,
        LAN_CONTROL_PATHS.complete,
        { v, askId: ask.id, linkCode },
        decodeCompleted,
        COMPLETE_TIMEOUT,
      );
      if (completed.access !== access || completed.backAccess !== backAccess) {
        return yield* new AskFailed({ failure: "link_failed" });
      }
      yield* links.admit(
        {
          environmentId,
          label,
          os,
          publicKey: confirmed.publicKey,
          ...ask.target,
          access,
          granted: backAccess,
          introducedBy: null,
        },
        confirmed.key,
        wanted,
      );
      yield* links.link(environmentId, completed.linkCode, access);
    }).pipe(
      Effect.mapError(failedAs("link_failed")),
      Effect.onError(() =>
        links
          .drop(environmentId, { why: "failed", tell: target })
          .pipe(Effect.ignoreCause({ log: true })),
      ),
    );
    return backAccess === null ? undefined : { askId: ask.id, access };
  });

  const finishOne = Effect.fn("LanNetwork.finishOne")(function* (ask: AskState) {
    yield* connect(ask).pipe(
      Effect.flatMap((joined) =>
        SubscriptionRef.update(state, (now) => {
          const group = now.groups.get(ask.group);
          return {
            ...patchAsk(now, ask.id, { status: "connected", trusted: false }),
            groups:
              joined === undefined || group === undefined
                ? now.groups
                : withEntry(now.groups, ask.group, {
                    ...group,
                    joined: withEntry(group.joined, ask.environmentId, joined),
                  }),
          };
        }),
      ),
      Effect.catchCause((cause) => {
        const error = cause.reasons.find((reason) => reason._tag === "Fail")?.error;
        return Effect.logWarning("Could not connect to a machine on the local network", {
          environmentId: ask.environmentId,
          cause,
        }).pipe(
          Effect.andThen(
            SubscriptionRef.update(state, (now) =>
              patchAsk(now, ask.id, {
                status: "failed",
                failure: error?.failure ?? "link_failed",
                trusted: false,
              }),
            ),
          ),
          // Or the other side takes no new request until this one runs out.
          Effect.andThen(withdraw(ask)),
        );
      }),
    );
  });

  const introduceTo = (
    receiver: EnvironmentId,
    askId: string,
    other: EnvironmentId,
    access: LanIntroduce["machine"]["access"],
  ) =>
    Effect.suspend(() => {
      const target = links.targetOf(receiver);
      const record = current().peers.get(other)?.record;
      if (target === undefined || record === undefined) return Effect.void;
      const { environmentId, label, os, publicKey, address, port } = record;
      return links
        .call(
          target,
          LAN_CONTROL_PATHS.introduce,
          {
            v,
            askId,
            machine: { environmentId, label, os, publicKey, address, port, access },
          } satisfies LanIntroduce,
          decodeAcknowledged,
        )
        .pipe(Effect.retry(retryUnreachable), Effect.asVoid);
    });

  /**
   * Introduces the machines of one group that ended up connected both ways, to each other and to
   * those connected before. Only pairs that were not introduced yet, so it can run any time.
   */
  const introduceGroup = Effect.fn("LanNetwork.introduceGroup")(function* (groupId: string) {
    yield* links.pruneNow;
    const pairs = yield* SubscriptionRef.modify(state, (now) => {
      const group = now.groups.get(groupId);
      if (group === undefined) return [[], now];
      const answers = (id: EnvironmentId) => now.peers.get(id)?.reachable === true;
      const members = [
        ...[...group.joined]
          .filter(([environmentId]) => answers(environmentId))
          .map(([environmentId, { askId, access }]) => ({ environmentId, askId, access })),
        ...group.standing
          .filter((id) => answers(id) && isFullPeer(now.peers.get(id)))
          .map((environmentId) => ({
            environmentId,
            askId: undefined,
            access: "full-access" as const,
          })),
      ].sort((a, b) => (a.environmentId < b.environmentId ? -1 : 1));
      const pairs = members.flatMap((a, index) =>
        members.slice(index + 1).flatMap((b) => {
          const first = a.environmentId;
          const second = b.environmentId;
          const askId = a.askId ?? b.askId;
          // Two that were connected before are not this group's to introduce.
          if (askId === undefined || group.introduced.has(pairOf(first, second))) return [];
          return [
            {
              first,
              second,
              toFirst: a.askId ?? askId,
              toSecond: b.askId ?? askId,
              access: lowerAccess(a.access, b.access),
            },
          ];
        }),
      );
      if (pairs.length === 0) return [pairs, now];
      const introduced = new Set([
        ...group.introduced,
        ...pairs.map(({ first, second }) => pairOf(first, second)),
      ]);
      return [pairs, { ...now, groups: withEntry(now.groups, groupId, { ...group, introduced }) }];
    });
    yield* Effect.forEach(
      pairs,
      ({ first, second, toFirst, toSecond, access }) =>
        // The lower ID calls the other as soon as it is introduced, so the other must know first.
        introduceTo(second, toSecond, first, access).pipe(
          Effect.andThen(introduceTo(first, toFirst, second, access)),
          Effect.catch((cause) =>
            Effect.logWarning("Could not introduce two machines on the local network", {
              machines: [first, second],
              cause,
            }).pipe(
              // One that may be asleep is tried again; one that refused has answered.
              Effect.andThen(
                SubscriptionRef.update(state, (now) => {
                  const group = now.groups.get(groupId);
                  if (group === undefined || cause.reason === "refused") return now;
                  const introduced = new Set(group.introduced);
                  introduced.delete(pairOf(first, second));
                  return {
                    ...now,
                    groups: withEntry(now.groups, groupId, { ...group, introduced }),
                  };
                }),
              ),
            ),
          ),
        ),
      { concurrency: 8, discard: true },
    );
  });

  /** For machines that slept while the rest of their group was introduced. */
  const introduceMissed = Effect.suspend(() =>
    Effect.forEach([...current().groups.keys()], introduceGroup, { discard: true }),
  );

  const finish = Effect.fn("LanNetwork.finish")(function* (input: LanFinishInput) {
    if (!current().enabled) return yield* new LanError({ reason: "disabled" });
    const wanted = new Set<string>(input.askIds);
    const now = yield* Clock.currentTimeMillis;
    const { claimed, asks } = yield* SubscriptionRef.modify(state, (before) => {
      const pruned = prune(before, now);
      const asks = [...pruned.asks.values()].filter((ask) => wanted.has(ask.id));
      const claimed = asks.filter((ask) => ask.status === "allowed");
      return [
        { claimed, asks },
        claimed.reduce((next, ask) => patchAsk(next, ask.id, { status: "finishing" }), pruned),
      ];
    });
    if (asks.length === 0) return yield* new LanError({ reason: "not_found" });
    if (
      claimed.length === 0 &&
      !asks.some((ask) => ask.status === "finishing" || ask.status === "connected")
    ) {
      return yield* new LanError({
        reason: asks.some((ask) => ask.status === "expired") ? "expired" : "not_allowed",
      });
    }
    // In the background, so a client that disconnects does not leave a machine half connected.
    const linked = yield* Effect.forEach(claimed, finishOne, {
      concurrency: "unbounded",
      discard: true,
    }).pipe(links.inBackground);
    yield* Effect.forEach([...new Set(claimed.map((ask) => ask.group))], introduceGroup, {
      discard: true,
    }).pipe((introduce) => Fiber.await(linked).pipe(Effect.andThen(introduce)), links.inBackground);
    yield* Fiber.join(linked);
  });

  /** Takes asks off the list. One being finished stays until it is known how it ends. */
  const remove = Effect.fn("LanNetwork.removeAsks")(function* (which: (ask: AskState) => boolean) {
    const removed = yield* SubscriptionRef.modify(state, (now) => {
      const removes = (ask: AskState) => ask.status !== "finishing" && which(ask);
      return [
        [...now.asks.values()].filter(removes),
        { ...now, asks: withEntries(now.asks, (ask) => !removes(ask)) },
      ];
    });
    for (const ask of removed) {
      yield* FiberMap.remove(running, ask.id);
      if (isOpenAsk(ask)) yield* withdraw(ask);
    }
  });

  const cancel = (input: LanCancelInput) => {
    const ids = new Set<string>(input.askIds);
    return remove((ask) => ids.has(ask.id));
  };

  return { ask, finish, cancel, withdrawAll: remove(isOpenAsk), introduceMissed };
});
