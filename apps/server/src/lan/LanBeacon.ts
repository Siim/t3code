import type * as NodeOS from "node:os";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { isBenchmarkingAddressHost } from "@t3tools/shared/hostClassification";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { isAdvertisableAddress, isTailscaleInterface } from "../environment/DirectEndpoints.ts";
import { forkParked } from "../serverActivation.ts";
import { isVirtualInterface, WINDOWS_HOST_ADAPTER_MAC } from "../startupAccess.ts";
import * as LanBeaconMulticast from "./LanBeaconMulticast.ts";
import { LAN_PROTOCOL_VERSION } from "./LanProtocol.ts";

/** Where a beacon came from. The packet proves nothing about who sent it. */
export interface LanSighting {
  /** The random name the server there took when it started. */
  readonly id: string;
  /** The packet's source address, never one the packet claims. */
  readonly address: string;
  /** The TCP port it says it takes requests on. */
  readonly port: number;
}

/** Announces this server on the local network with UDP multicast, and hears others do so. */
export class LanBeacon extends Context.Service<
  LanBeacon,
  {
    /** The random name this server announces, new on every start. */
    readonly id: string;
    /** Announces `port` until the scope closes, which also says goodbye. */
    readonly announce: (port: number) => Effect.Effect<void, never, Scope.Scope>;
    /** The machines heard from lately, on every change, starting with the current ones. */
    readonly sightings: Stream.Stream<ReadonlyArray<LanSighting>>;
    /** Asks everyone to announce themselves now, for someone opening the list. */
    readonly search: Effect.Effect<void>;
    /** Whether multicast works on at least one interface, now and on every change. */
    readonly available: Stream.Stream<boolean>;
  }
>()("t3/lan/LanBeacon") {}

/** `who` also asks everyone to answer with `here`. Nothing in a packet may name the machine. */
const Beacon = Schema.Struct({
  v: Schema.Literal(LAN_PROTOCOL_VERSION),
  kind: Schema.Literals(["here", "who", "bye"]),
  id: Schema.String.check(Schema.isPattern(/^[\w-]{1,64}$/)),
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
});
const BeaconJson = Schema.fromJsonString(Beacon);
const encodeBeacon = Schema.encodeSync(BeaconJson);
const decodeBeacon = Schema.decodeUnknownOption(BeaconJson);

const MAX_PACKET_BYTES = 512;
/** Several servers can run on one machine, so this is above `LAN_MAX_MACHINES`. */
const MAX_SIGHTINGS = 64;
const FORGET_MILLIS = 90_000;
/** How often the interfaces are read, and how long a failure waits for the next try. */
const CHECK_MILLIS = 5_000;
/** A check this late means the machine slept. */
const SLEPT_MILLIS = 15_000;
/** Wi-Fi drops multicast now and then, so a search asks this often, after 0, 1 and 3 seconds. */
const ASKS = 3;
/** Answers to `who` keep this distance, however many ask. */
const ANSWER_GAP_MILLIS = 1_000;
/** Packets from one round reach us within this time, one from each of the sender's networks. */
const ROUND_MILLIS = 1_000;

// Tunnels have no hardware address; the names are for those that make one up.
const NO_HARDWARE_ADDRESS = "00:00:00:00:00:00";
const TUNNEL_INTERFACE = /^(utun|tun|tap|wg|ppp|ipsec|zt|feth)/i;

// A forged source of 0.0.0.0 would lead callers to this machine's own loopback.
const isLanAddress = (address: string): boolean =>
  isAdvertisableAddress(address) &&
  !address.startsWith("0.") &&
  !isBenchmarkingAddressHost(address);

/** One address for each interface that leads to a local network. */
const lanAddresses = (
  interfaces: ReturnType<typeof NodeOS.networkInterfaces>,
  platform: NodeJS.Platform,
): ReadonlyArray<string> =>
  Object.entries(interfaces).flatMap(([name, entries = []]) => {
    if (
      isVirtualInterface(name, platform) ||
      TUNNEL_INTERFACE.test(name) ||
      isTailscaleInterface(name, entries)
    ) {
      return [];
    }
    const entry = entries.find(
      ({ address, internal, mac }) =>
        !internal &&
        isLanAddress(address) &&
        mac !== NO_HARDWARE_ADDRESS &&
        !(platform === "win32" && WINDOWS_HOST_ADAPTER_MAC.test(mac)),
    );
    return entry === undefined ? [] : [entry.address];
  });

// Monotonic, so setting the wall clock neither forgets machines nor keeps them.
const monotonicMillis = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos / 1_000_000n));

/** @public */
export const make = Effect.gen(function* () {
  const multicast = yield* LanBeaconMulticast.LanBeaconMulticast;
  const networkInterfaces = yield* HostProcess.NetworkInterfaces;
  const platform = yield* HostProcess.Platform;
  const id = yield* (yield* SecureRandom.SecureRandom).uuidV4();

  const heard = new Map<string, LanSighting & { readonly at: number }>();
  const sightings = yield* SubscriptionRef.make<ReadonlyArray<LanSighting>>([]);
  const available = yield* SubscriptionRef.make(true);
  const reschedules = yield* Queue.sliding<void>(1);
  let asksLeft = 0;
  let sentAt = Number.NEGATIVE_INFINITY;
  let dueAt = 0;

  // The helpers below are untraced: they run for every packet or check, for as long as the server.
  const publish = Effect.suspend(() =>
    SubscriptionRef.set(
      sightings,
      Array.from(heard.values(), ({ id, address, port }) => ({ id, address, port })),
    ),
  );

  const report = Effect.fnUntraced(function* (
    works: boolean,
    cause?: LanBeaconMulticast.LanMulticastError,
  ) {
    if (works === (yield* SubscriptionRef.get(available))) return;
    yield* SubscriptionRef.set(available, works);
    yield* works
      ? Effect.logInfo("This server can be found on the local network again")
      : Effect.logWarning("This server cannot be found on the local network", {
          reason: cause === undefined ? "no local network" : cause.operation,
          ...(cause === undefined ? {} : { cause }),
        });
  });

  const forgetSilent = Effect.gen(function* () {
    const now = yield* monotonicMillis;
    const before = heard.size;
    for (const [key, { at }] of heard) {
      if (now - at >= FORGET_MILLIS) heard.delete(key);
    }
    if (heard.size !== before) yield* publish;
  });

  const readLan = Effect.try({
    try: () => lanAddresses(networkInterfaces(), platform),
    catch: (cause) => new LanBeaconMulticast.LanMulticastError({ operation: "interfaces", cause }),
  });

  const sendSoon = Effect.map(monotonicMillis, (now) => {
    const at = Math.max(now, sentAt + ANSWER_GAP_MILLIS);
    if (at >= dueAt) return;
    dueAt = at;
    Queue.offerUnsafe(reschedules, undefined);
  });

  const hear = Effect.fnUntraced(function* (packet: LanBeaconMulticast.LanPacket) {
    if (packet.bytes.length > MAX_PACKET_BYTES || !isLanAddress(packet.address)) return;
    const beacon = decodeBeacon(new TextDecoder().decode(packet.bytes));
    if (Option.isNone(beacon) || beacon.value.id === id) return;
    const { kind, port } = beacon.value;
    const known = heard.get(beacon.value.id);
    if (kind === "bye") {
      heard.delete(beacon.value.id);
      if (known !== undefined) yield* publish;
      return;
    }
    if (kind === "who") yield* sendSoon;
    if (known === undefined && heard.size >= MAX_SIGHTINGS) return;
    const at = yield* monotonicMillis;
    const moved = known?.address !== packet.address || known.port !== port;
    // Following both addresses of a machine on two networks would switch twice every round.
    if (known !== undefined && moved && at - known.at < ROUND_MILLIS) return;
    heard.set(beacon.value.id, { id: beacon.value.id, address: packet.address, port, at });
    if (moved) yield* publish;
  });

  /** Runs until the network changes, or fails once nothing gets out. */
  const onNetwork = Effect.fnUntraced(function* (port: number, lan: ReadonlyArray<string>) {
    const socket = yield* multicast.open;
    const say = Effect.fnUntraced(function* (kind: (typeof Beacon.Type)["kind"]) {
      const bytes = new TextEncoder().encode(
        encodeBeacon({ v: LAN_PROTOCOL_VERSION, kind, id, port }),
      );
      const [sent, failures] = yield* Effect.partition(lan, (via) => socket.send(via, bytes));
      return sent.length > 0 ? undefined : failures[0];
    });

    const talk = Effect.gen(function* () {
      asksLeft = ASKS;
      dueAt = yield* monotonicMillis;
      let checkAt = dueAt + CHECK_MILLIS;
      let checkedAt = yield* Clock.currentTimeMillis;
      while (true) {
        const now = yield* monotonicMillis;
        if (now >= checkAt) {
          yield* forgetSilent;
          const wallClock = yield* Clock.currentTimeMillis;
          const slept = wallClock - checkedAt >= SLEPT_MILLIS;
          if (slept || (yield* readLan).join() !== lan.join()) return;
          checkedAt = wallClock;
          checkAt = now + CHECK_MILLIS;
        }
        if (now >= dueAt) {
          const kind = asksLeft > 0 ? "who" : "here";
          asksLeft = Math.max(0, asksLeft - 1);
          const last = asksLeft === 0;
          sentAt = now;
          dueAt =
            now + (last ? yield* Random.nextIntBetween(27_000, 33_000) : (ASKS - asksLeft) * 1_000);
          const failure = yield* say(kind);
          if (failure === undefined) yield* report(true);
          else if (last) return yield* failure;
        }
        yield* Queue.take(reschedules).pipe(
          Effect.timeoutOption(Math.max(0, Math.min(dueAt, checkAt) - now)),
        );
      }
    });

    yield* Effect.raceFirst(Stream.runForEach(socket.packets, hear), talk).pipe(
      Effect.onInterrupt(() => say("bye")),
    );
  }, Effect.scoped);

  const waitForNextTry = Effect.andThen(Effect.sleep(CHECK_MILLIS), forgetSilent);

  const run = Effect.fnUntraced(
    function* (port: number) {
      const lan = yield* readLan;
      if (lan.length > 0) return yield* onNetwork(port, lan);
      yield* report(false);
      yield* waitForNextTry;
    },
    Effect.catchTags({
      LanMulticastError: (error) => Effect.andThen(report(false, error), waitForNextTry),
    }),
  );

  return LanBeacon.of({
    id,
    announce: Effect.fn("LanBeacon.announce")(function* (port) {
      yield* Effect.addFinalizer(() => {
        heard.clear();
        return Effect.andThen(publish, SubscriptionRef.set(available, true));
      });
      yield* forkParked(Effect.forever(run(port)));
    }),
    // A reader that falls behind gets the latest list, so a flood cannot pile lists up for it.
    sightings: SubscriptionRef.changes(sightings).pipe(
      Stream.buffer({ capacity: 1, strategy: "sliding" }),
    ),
    search: Effect.suspend(() => {
      asksLeft = ASKS;
      return sendSoon;
    }),
    available: SubscriptionRef.changes(available),
  });
});

export const layer = Layer.effect(LanBeacon, make).pipe(Layer.provide(LanBeaconMulticast.layer));
