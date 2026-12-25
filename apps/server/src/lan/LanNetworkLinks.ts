import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { withoutParentSpan } from "../serverActivation.ts";
import * as LanChannel from "./LanChannel.ts";
import * as LanIdentity from "./LanIdentity.ts";
import {
  ASK_LIFETIME,
  candidatesOf,
  distinctAddresses,
  forwardUrl,
  isBlocked,
  type LanNetworkState,
  patchPeer,
  prune,
  withEntries,
  withEntry,
  withoutMachine,
} from "./LanNetworkState.ts";
import * as LanPeers from "./LanPeers.ts";
import * as LanPeerSessions from "./LanPeerSessions.ts";
import {
  LAN_CONTROL_PATHS,
  LAN_PROTOCOL_VERSION,
  LanAcknowledged,
  LanPing,
} from "./LanProtocol.ts";

const CALL_TIMEOUT = "10 seconds";
const TELL_TIMEOUT = "5 seconds";
const LABEL_LENGTH = 120;
/** Half of what an unused link lasts. */
const RENEW_LINK_BEFORE = { days: 15 };

/** A machine to call on its control channel, with the key a person or an introducer confirmed. */
export interface LanTarget {
  readonly environmentId: EnvironmentId;
  readonly key: Uint8Array;
  readonly addresses: ReadonlyArray<LanChannel.LanAddress>;
}

/** The machine a step was for was disconnected or replaced here before that step came. */
class LanSupersededError extends Schema.TaggedError<LanSupersededError>()("LanSupersededError", {
  environmentId: EnvironmentId,
}) {
  override get message(): string {
    return "That machine was disconnected or replaced here in the meantime.";
  }
}

export const isSameKey = (a: Uint8Array | null | undefined, b: Uint8Array) =>
  a !== null && a !== undefined && Buffer.compare(a, b) === 0;

const decodePing = Schema.decodeUnknownEffect(LanPing);
const decodeAcknowledged = Schema.decodeUnknownEffect(LanAcknowledged);

/** Tries again when nothing answered, since the other side may just be opening its way in. */
export const retryUnreachable = {
  times: 2,
  schedule: Schedule.spaced("2 seconds"),
  while: (error: { readonly reason: string }) => error.reason === "unreachable",
};

/**
 * The machines connected to this one: their ways in and out, what each side was given, and whether
 * they answer. Asking, answering and introducing all end here.
 */
export const make = Effect.fn("LanNetworkLinks.make")(function* (
  state: SubscriptionRef.SubscriptionRef<LanNetworkState>,
) {
  const channel = yield* LanChannel.LanChannel;
  const identity = yield* LanIdentity.LanIdentity;
  const lanPeers = yield* LanPeers.LanPeers;
  const sessions = yield* LanPeerSessions.LanPeerSessions;
  const peerLinks = yield* PeerLinks.PeerLinks;
  const peerMcp = yield* PeerMcpClient.PeerMcpClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const self = yield* environment.getEnvironmentId;
  const scope = yield* Effect.scope;
  const forwards = new Map<EnvironmentId, Scope.Closeable>();
  const checks = yield* FiberMap.make<EnvironmentId>();
  /** Held only for work on this machine, never while another one is asked something. */
  const local = yield* Semaphore.make(1);

  const current = () => SubscriptionRef.getUnsafe(state);
  const peerOf = (environmentId: EnvironmentId) => current().peers.get(environmentId);

  /** Work that must finish although the call that began it may go away. */
  const inBackground = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    withoutParentSpan(effect).pipe(Effect.forkIn(scope));

  /** For a person's order, which must be carried out even if the client that sent it goes away. */
  const toTheEnd = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    inBackground(effect).pipe(Effect.flatMap(Fiber.join));

  const pruneNow = Clock.currentTimeMillis.pipe(
    Effect.flatMap((now) => SubscriptionRef.update(state, (before) => prune(before, now))),
  );
  /** Takes a request that begins now off the lists a person sees, once it ran out. */
  const pruneLater = pruneNow.pipe(Effect.delay(ASK_LIFETIME), inBackground, Effect.asVoid);

  const presence = environment.getDescriptor.pipe(
    Effect.map(({ label, platform }) => ({
      label: label.trim().slice(0, LABEL_LENGTH).trim(),
      os: platform.os,
    })),
  );

  const call = <A>(
    target: LanTarget,
    path: string,
    body: unknown,
    decode: (reply: unknown) => Effect.Effect<A, Schema.SchemaError>,
    timeout: Duration.Input = CALL_TIMEOUT,
  ) =>
    channel
      .call({
        from: self,
        to: target.environmentId,
        key: target.key,
        addresses: target.addresses,
        path,
        body,
      })
      .pipe(
        Effect.timeoutOrElse({
          duration: timeout,
          orElse: () => Effect.fail(new LanChannel.LanChannelError({ reason: "unreachable" })),
        }),
        Effect.flatMap(decode),
        Effect.catchTags({
          SchemaError: (cause) =>
            Effect.fail(new LanChannel.LanChannelError({ reason: "refused", cause })),
        }),
      );

  const targetOf = (environmentId: EnvironmentId): LanTarget | undefined => {
    const peer = peerOf(environmentId);
    if (peer === undefined || peer.key === null) return undefined;
    const { address, port } = peer.record;
    return {
      environmentId,
      key: peer.key,
      addresses: distinctAddresses([{ address, port }, ...candidatesOf(current(), environmentId)]),
    };
  };

  const closeForward = (environmentId: EnvironmentId) =>
    Effect.suspend(() => {
      const open = forwards.get(environmentId);
      forwards.delete(environmentId);
      return open === undefined ? Effect.void : Scope.close(open, Exit.void);
    });

  /** Opens this machine's port to another, and moves the link along when it had to change. */
  const openForward = Effect.fn("LanNetworkLinks.openForward")(function* (
    target: LanTarget,
    preferredPort: number | null,
  ) {
    yield* closeForward(target.environmentId);
    const open = yield* Scope.fork(scope);
    // Still leads there while the machine is being disconnected, when it is no longer listed.
    let known = target.addresses;
    const { port } = yield* channel
      .forward({
        from: self,
        to: target.environmentId,
        key: target.key,
        preferredPort,
        addresses: () => (known = targetOf(target.environmentId)?.addresses ?? known),
      })
      .pipe(
        Scope.provide(open),
        Effect.onError(() => Scope.close(open, Exit.void)),
      );
    forwards.set(target.environmentId, open);
    if (preferredPort !== null && port !== preferredPort) {
      yield* peerLinks
        .moveAddress({
          environmentId: target.environmentId,
          from: forwardUrl(preferredPort),
          to: forwardUrl(port),
        })
        .pipe(Effect.ignoreCause({ log: true }));
    }
    return port;
  });

  /** The name of the link to `environmentId`, however it was made. */
  const linkedAs = (environmentId: EnvironmentId) =>
    peerLinks.get(environmentId).pipe(
      Effect.map(
        Option.match({
          onNone: () => null,
          onSome: ({ label }) => label.trim() || environmentId,
        }),
      ),
    );

  /**
   * Whether another machine's word is enough to connect this one. Nobody here looks at it, so it
   * may not take a name that is in use, nor bring back what a person here turned away.
   */
  const mayBeIntroduced = Effect.fnUntraced(function* ({
    environmentId,
    publicKey,
  }: Pick<LanPeers.LanPeerRecord, "environmentId" | "publicKey">) {
    const linked = yield* linkedAs(environmentId);
    const { peers, refusals } = current();
    const known = peers.get(environmentId);
    return (
      (known === undefined ? linked === null : known.record.publicKey === publicKey) &&
      !refusals.some(
        (other) => other.environmentId === environmentId || other.publicKey === publicKey,
      )
    );
  });

  /**
   * A code for `environmentId` to link here with, in place of anything it was given before. That
   * signs its apps out too: they pair again once `admit` over there dates the connection anew.
   * Like `admit`, it fails when `wanted` no longer holds: a person may disconnect the machine
   * while it connects.
   */
  const mint = Effect.fn("LanNetworkLinks.mint")(function* <E>(
    environmentId: EnvironmentId,
    label: string,
    access: AuthMcpClientAccess,
    wanted: Effect.Effect<boolean, E>,
  ) {
    if (!(yield* wanted)) return yield* new LanSupersededError({ environmentId });
    yield* sessions.revoke(environmentId);
    return yield* sessions.mintLinkCode({ environmentId, label, access });
  }, local.withPermit);

  /** Saves a machine both sides agreed on, and opens the ways in and out. */
  const admit = Effect.fn("LanNetworkLinks.admit")(
    function* <E>(
      agreed: Omit<LanPeers.LanPeerRecord, "forwardPort" | "connectedAt">,
      key: Uint8Array,
      wanted: Effect.Effect<boolean, E>,
    ) {
      const { environmentId, publicKey, address, port, introducedBy } = agreed;
      if (isBlocked(current(), publicKey) || !(yield* wanted)) {
        return yield* new LanSupersededError({ environmentId });
      }
      const known = peerOf(environmentId)?.record;
      const forwardPort = yield* openForward(
        { environmentId, key, addresses: [{ address, port }] },
        known?.publicKey === publicKey ? known.forwardPort : null,
      );
      const record = { ...agreed, forwardPort, connectedAt: yield* DateTime.now };
      yield* lanPeers.save(record).pipe(Effect.onError(() => closeForward(environmentId)));
      // A person who confirmed a code takes back that somebody here disconnected it.
      const lifts = (other: LanPeers.LanRefusalRecord) =>
        introducedBy === null &&
        other.kind === "disconnected" &&
        (other.environmentId === environmentId || other.publicKey === publicKey);
      yield* Effect.forEach(
        current().refusals.filter(lifts),
        (other) => lanPeers.pardon(other.publicKey),
        { discard: true },
      );
      yield* SubscriptionRef.update(state, (now) => ({
        ...now,
        refusals: now.refusals.filter((other) => !lifts(other)),
        peers: withEntry(now.peers, environmentId, { record, key, reachable: true }),
        introductions: withEntries(
          now.introductions,
          ({ machine }, id) => id !== environmentId || machine.publicKey === publicKey,
        ),
      }));
    },
    Effect.uninterruptible,
    local.withPermit,
  );

  /** Links to an admitted machine with the code it handed over. */
  const link = Effect.fn("LanNetworkLinks.link")(function* (
    environmentId: EnvironmentId,
    pairingCode: string,
    access: AuthMcpClientAccess,
  ) {
    const port = peerOf(environmentId)?.record.forwardPort ?? 0;
    yield* peerLinks
      .linkConfirmed({ environmentId, url: forwardUrl(port), pairingCode, access })
      .pipe(Effect.retry(retryUnreachable));
    if (peerOf(environmentId) !== undefined) return;
    // Disconnected in the meantime, when there was no link to end yet.
    yield* peerLinks.unlink(environmentId);
    return yield* new LanSupersededError({ environmentId });
  });

  const tell = (target: LanTarget) =>
    call(target, LAN_CONTROL_PATHS.forget, { v: LAN_PROTOCOL_VERSION }, decodeAcknowledged).pipe(
      Effect.timeoutOption(TELL_TIMEOUT),
      Effect.ignore,
    );

  /** Turns a key away from now on, in place of an earlier refusal of it. */
  const refuse = (record: LanPeers.LanRefusalRecord) =>
    lanPeers.refuse(record).pipe(
      Effect.andThen(
        SubscriptionRef.update(state, (now) => ({
          ...now,
          refusals: [
            ...now.refusals.filter((other) => other.publicKey !== record.publicKey),
            record,
          ],
          introductions: withEntries(
            now.introductions,
            ({ machine }) => machine.publicKey !== record.publicKey,
          ),
        })),
      ),
    );

  /**
   * Disconnects a machine. What it may do here ends first and does not depend on the network;
   * then this side's link goes, and `tell` lets the other side end its half.
   */
  const drop = Effect.fn("LanNetworkLinks.drop")(function* (
    environmentId: EnvironmentId,
    options: {
      /** A person here disconnected it, it left by itself, or connecting it failed halfway. */
      readonly why: "person" | "left" | "failed";
      readonly tell?: LanTarget | undefined;
      /** Spares a machine that holds the name with another key by now. */
      readonly key?: Uint8Array;
    },
  ) {
    const dropped = yield* Effect.gen(function* () {
      const peer = peerOf(environmentId);
      if (peer !== undefined && options.key !== undefined && !isSameKey(peer.key, options.key)) {
        return false;
      }
      yield* sessions.revoke(environmentId);
      if (
        peer !== undefined &&
        options.why === "person" &&
        !isBlocked(current(), peer.record.publicKey)
      ) {
        const { publicKey, label } = peer.record;
        const refusedAt = yield* DateTime.now;
        yield* refuse({ publicKey, environmentId, label, kind: "disconnected", refusedAt });
      }
      yield* lanPeers.remove(environmentId);
      yield* SubscriptionRef.update(state, (now) => withoutMachine(now, environmentId));
      yield* channel.disconnect(environmentId);
      return true;
    }).pipe(Effect.uninterruptible, local.withPermit);
    if (!dropped) return;
    const forward = forwards.get(environmentId);
    // A link from before a failed attempt is not ours to end. The unlink ends this side's session
    // there, so it goes before the other side hangs up. Its failure must not keep that side from
    // hearing about this.
    yield* (options.why === "failed" ? Effect.void : peerLinks.unlink(environmentId)).pipe(
      Effect.ensuring(options.tell === undefined ? Effect.void : tell(options.tell)),
      // Unless the machine was connected again in the meantime.
      Effect.ensuring(
        Effect.suspend(() =>
          forwards.get(environmentId) === forward ? closeForward(environmentId) : Effect.void,
        ),
      ),
    );
  });

  /** Keeps a key out until a person unblocks it, and disconnects the machine that holds it. */
  const block = Effect.fn("LanNetworkLinks.block")(function* (
    record: Omit<LanPeers.LanRefusalRecord, "kind">,
  ) {
    yield* refuse({ ...record, kind: "blocked" }).pipe(local.withPermit);
    for (const [environmentId, { record: peer }] of current().peers) {
      if (peer.publicKey !== record.publicKey) continue;
      yield* drop(environmentId, { why: "person", tell: targetOf(environmentId) });
    }
  }, toTheEnd);

  /** It may ask again, but like one that was disconnected, only a person connects it. */
  const unblock = (environmentId: EnvironmentId) =>
    Effect.forEach(
      current().refusals.filter(
        (other) => other.kind === "blocked" && other.environmentId === environmentId,
      ),
      (other) => refuse({ ...other, kind: "disconnected" }),
      { discard: true },
    ).pipe(local.withPermit);

  /** Links back after the other side has its answer. Both directions work, or neither stays. */
  const linkBack = (target: LanTarget, pairingCode: string, access: AuthMcpClientAccess) =>
    link(target.environmentId, pairingCode, access).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not link back to a machine on the local network", {
          environmentId: target.environmentId,
          cause,
        }).pipe(
          Effect.andThen(
            drop(target.environmentId, { why: "failed", tell: target, key: target.key }),
          ),
          Effect.ignoreCause({ log: true }),
        ),
      ),
    );

  const save = (environmentId: EnvironmentId, patch: Parameters<typeof lanPeers.update>[1]) =>
    lanPeers.update(environmentId, patch).pipe(
      Effect.ignoreCause({ log: true }),
      Effect.andThen(
        SubscriptionRef.update(state, (now) => {
          const peer = now.peers.get(environmentId);
          return peer === undefined
            ? now
            : patchPeer(now, environmentId, { record: { ...peer.record, ...patch } });
        }),
      ),
    );

  const ping = Effect.gen(function* () {
    const port = current().port;
    if (port === null) return undefined;
    const { label } = yield* presence;
    return { v: LAN_PROTOCOL_VERSION, label, port } satisfies LanPing;
  });

  /** Uses a link that would run out soon, which renews it on the other side. */
  const renewLink = Effect.fn("LanNetworkLinks.renewLink")(function* (
    environmentId: EnvironmentId,
  ) {
    const link = yield* peerLinks.get(environmentId);
    const soon = DateTime.add(yield* DateTime.now, RENEW_LINK_BEFORE);
    if (Option.isNone(link) || DateTime.isGreaterThan(link.value.expiresAt, soon)) return;
    yield* peerMcp.call({
      environmentId,
      tool: "orchestrator_capabilities",
      arguments: {},
      limits: { runtimeMode: "approval-required", interactionMode: "plan" },
      success: Schema.Unknown,
    });
  });

  /**
   * Finds where a machine answers now. Only its key proves an address, so a new one is stored
   * after the keyed channel worked there and not because something claimed it.
   */
  const checkNow = Effect.fn("LanNetworkLinks.check")(function* (
    environmentId: EnvironmentId,
    heardAt?: LanChannel.LanAddress,
  ) {
    const target = targetOf(environmentId);
    const body = yield* ping;
    if (target === undefined || body === undefined) return;
    const places = distinctAddresses([
      ...(heardAt === undefined ? [] : [heardAt]),
      ...target.addresses,
    ]);
    for (const place of places) {
      const answer = yield* call(
        { ...target, addresses: [place] },
        LAN_CONTROL_PATHS.ping,
        body,
        decodePing,
      ).pipe(Effect.option);
      if (answer._tag === "None") continue;
      const record = peerOf(environmentId)?.record;
      const { label } = answer.value;
      if (
        record !== undefined &&
        (record.address !== place.address || record.port !== place.port || record.label !== label)
      ) {
        yield* save(environmentId, { ...place, label });
      }
      yield* SubscriptionRef.update(state, (now) =>
        patchPeer(now, environmentId, { reachable: true }),
      );
      return yield* renewLink(environmentId);
    }
    yield* SubscriptionRef.update(state, (now) =>
      patchPeer(now, environmentId, { reachable: false }),
    );
  });

  /**
   * Checks in the background. A newer reason to look replaces a check under way, except a ping:
   * two machines checking each other would restart one another for ever.
   */
  const check = (environmentId: EnvironmentId, heardAt?: LanChannel.LanAddress) =>
    peerOf(environmentId) === undefined
      ? Effect.void
      : FiberMap.run(
          checks,
          environmentId,
          withoutParentSpan(checkNow(environmentId, heardAt)).pipe(
            Effect.ignoreCause({ log: true }),
          ),
          { onlyIfMissing: heardAt !== undefined },
        ).pipe(Effect.asVoid);

  /** Answers a ping, which also tells where the machine is now. */
  const heard = Effect.fn("LanNetworkLinks.heard")(function* (
    environmentId: EnvironmentId,
    from: LanChannel.LanAddress,
  ) {
    const record = peerOf(environmentId)?.record;
    if (
      record !== undefined &&
      (record.address !== from.address ||
        record.port !== from.port ||
        peerOf(environmentId)?.reachable === false)
    ) {
      yield* check(environmentId, from);
    }
    return yield* ping;
  });

  /** Reads what was saved. Without `connect` it only lists, so a machine can still be forgotten. */
  const load = Effect.fn("LanNetworkLinks.load")(function* (connect: boolean) {
    const [records, refusals] = yield* Effect.all([lanPeers.list, lanPeers.refusals]);
    const peers = yield* Effect.forEach(records, (record) =>
      Effect.gen(function* () {
        return connect ? yield* identity.sharedKey(record.publicKey) : null;
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("A connected machine's key could not be used", {
            environmentId: record.environmentId,
            cause,
          }).pipe(Effect.as(null)),
        ),
        Effect.map((key) => [record.environmentId, { record, key, reachable: false }] as const),
      ),
    );
    yield* SubscriptionRef.update(state, (now) => ({
      ...now,
      loaded: true,
      peers: new Map(peers),
      refusals,
    }));
  });

  const openSaved = Effect.fn("LanNetworkLinks.openSaved")(function* () {
    yield* Effect.forEach(
      [...current().peers.values()],
      ({ record }) =>
        Effect.gen(function* () {
          const target = targetOf(record.environmentId);
          if (target === undefined) return;
          const forwardPort = yield* openForward(target, record.forwardPort);
          if (forwardPort !== record.forwardPort)
            yield* save(record.environmentId, { forwardPort });
        }).pipe(local.withPermit, Effect.ignoreCause({ log: true })),
      { discard: true },
    );
  });

  const checkAll = Effect.suspend(() =>
    Effect.forEach([...current().peers.keys()], (environmentId) => check(environmentId), {
      discard: true,
    }),
  );

  /** Ends what an earlier key of this machine still has open, now that a person confirmed another. */
  const replace = (environmentId: EnvironmentId, publicKey: string) =>
    Effect.suspend(() => {
      const known = peerOf(environmentId)?.record.publicKey;
      return known === undefined || known === publicKey
        ? Effect.void
        : channel.disconnect(environmentId);
    });

  return {
    self,
    presence,
    inBackground,
    toTheEnd,
    pruneNow,
    pruneLater,
    call,
    targetOf,
    linkedAs,
    mayBeIntroduced,
    mint,
    admit,
    link,
    linkBack,
    block,
    unblock,
    drop,
    replace,
    check,
    checkAll,
    heard,
    load,
    openSaved,
  };
});

export type LanNetworkLinks = Effect.Success<ReturnType<typeof make>>;
