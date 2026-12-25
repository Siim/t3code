import type * as NodeOS from "node:os";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as LanBeacon from "./LanBeacon.ts";
import * as LanBeaconMulticast from "./LanBeaconMulticast.ts";

type Interfaces = ReturnType<typeof NodeOS.networkInterfaces>;

const network = (address: string, mac = "aa:bb:cc:dd:ee:ff"): Interfaces[string] => [
  {
    address,
    netmask: "255.255.255.0",
    family: "IPv4",
    mac,
    internal: address.startsWith("127."),
    cidr: `${address}/24`,
  },
];

const ONLINE: Interfaces = {
  lo0: network("127.0.0.1", "00:00:00:00:00:00"),
  en0: network("192.168.1.10"),
  docker0: network("172.17.0.1"),
  tailscale0: network("100.101.102.103", "00:00:00:00:00:00"),
  utun4: network("10.8.0.2"),
};

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const setup = Effect.gen(function* () {
  const sent = yield* Queue.unbounded<{ readonly via: string; readonly packet: unknown }>();
  const state = { interfaces: ONLINE };
  let inbox: Queue.Queue<LanBeaconMulticast.LanPacket> | undefined;
  const beacon = yield* LanBeacon.make.pipe(
    Effect.provideService(HostProcess.NetworkInterfaces, () => state.interfaces),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(LanBeaconMulticast.LanBeaconMulticast, {
      open: Effect.gen(function* () {
        const packets = yield* Queue.unbounded<LanBeaconMulticast.LanPacket>();
        inbox = packets;
        return {
          packets: Stream.fromQueue(packets),
          send: (via: string, bytes: Uint8Array) =>
            Queue.offer(sent, { via, packet: decodeJson(new TextDecoder().decode(bytes)) }).pipe(
              Effect.asVoid,
            ),
        };
      }),
    }),
  );
  const receive = (packet: unknown, address = "192.168.1.20") =>
    Effect.sync(() => {
      if (inbox === undefined) throw new Error("Expected an open socket");
      const text = typeof packet === "string" ? packet : encodeJson(packet);
      Queue.offerUnsafe(inbox, { address, bytes: new TextEncoder().encode(text) });
    });
  const seen = (matches: (list: ReadonlyArray<LanBeacon.LanSighting>) => boolean) =>
    beacon.sightings.pipe(Stream.filter(matches), Stream.runHead, Effect.map(Option.getOrThrow));
  const turnsAvailable = (wanted: boolean) =>
    beacon.available.pipe(
      Stream.filter((available) => available === wanted),
      Stream.runHead,
    );
  return { beacon, state, sent, receive, seen, turnsAvailable };
});

const here = (id: string, port = 41773) => ({ v: 1, kind: "here", id, port });
const isEmpty = (list: ReadonlyArray<unknown>) => list.length === 0;

describe("LanBeacon", () => {
  it.effect(
    "lists a machine once at its latest address, until its goodbye or 90 s of silence",
    () =>
      Effect.gen(function* () {
        const { beacon, sent, receive, seen } = yield* setup;
        yield* beacon.announce(41773);
        yield* Queue.take(sent);

        yield* receive(here("a"));
        expect(yield* seen((list) => list.length > 0)).toEqual([
          { id: "a", address: "192.168.1.20", port: 41773 },
        ]);
        // The same round from the machine's second network must not move it back and forth.
        yield* receive(here("a"), "192.168.1.21");
        yield* receive(here("b"));
        expect((yield* seen((list) => list.length > 1))[0]?.address).toBe("192.168.1.20");

        yield* receive({ ...here("b"), kind: "bye" });
        yield* seen((list) => list.length === 1);

        yield* TestClock.adjust("60 seconds");
        yield* receive(here("a"), "192.168.1.21");
        expect(yield* seen((list) => list[0]?.address === "192.168.1.21")).toHaveLength(1);
        yield* TestClock.adjust("85 seconds");
        expect(yield* seen(() => true)).toHaveLength(1);
        yield* TestClock.adjust("10 seconds");
        yield* seen(isEmpty);
      }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
  );

  it.effect("drops its own packets and any it cannot trust", () =>
    Effect.gen(function* () {
      const { beacon, sent, receive, seen } = yield* setup;
      yield* beacon.announce(41773);
      yield* Queue.take(sent);

      yield* receive(here(beacon.id));
      yield* receive("{");
      yield* receive({ ...here("large"), padding: "x".repeat(512) });
      yield* receive({ ...here("newer"), v: 2 });
      yield* receive(here("bad port", 0));
      yield* receive(here("public"), "203.0.113.5");
      yield* receive(here("loopback"), "127.0.0.1");
      yield* receive(here("unspecified"), "0.0.0.0");
      yield* receive(here("good"));
      expect((yield* seen((list) => list.length > 0)).map(({ id }) => id)).toEqual(["good"]);
    }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
  );

  it.effect("holds a flood to 64 machines and one answer a second", () =>
    Effect.gen(function* () {
      const { beacon, sent, receive, seen } = yield* setup;
      yield* beacon.announce(41773);
      yield* TestClock.adjust("10 seconds");
      expect((yield* Queue.clear(sent)).map(({ packet }) => packet)).toEqual(
        [1, 2, 3].map(() => ({ v: 1, kind: "who", id: beacon.id, port: 41773 })),
      );

      yield* receive(here("known"));
      for (let index = 0; index < 200; index += 1) {
        yield* receive({ ...here(`flood-${index}`), kind: "who" });
      }
      yield* receive({ ...here("known"), kind: "bye" });
      const list = yield* seen(
        (current) => current.length > 0 && !current.some(({ id }) => id === "known"),
      );
      expect(list).toHaveLength(63);
      yield* TestClock.adjust("5 seconds");
      const answers = yield* Queue.clear(sent);
      expect(answers.length).toBeGreaterThanOrEqual(1);
      expect(answers.length).toBeLessThanOrEqual(2);
    }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
  );

  it.effect("announces only on real networks, again when one returns, and says goodbye", () =>
    Effect.gen(function* () {
      const { beacon, state, sent, receive, seen, turnsAvailable } = yield* setup;
      const scope = yield* Scope.make();
      yield* beacon.announce(41773).pipe(Scope.provide(scope));
      yield* TestClock.adjust("10 seconds");
      expect(new Set((yield* Queue.clear(sent)).map(({ via }) => via))).toEqual(
        new Set(["192.168.1.10"]),
      );

      state.interfaces = { lo0: ONLINE.lo0 };
      yield* TestClock.adjust("5 seconds");
      yield* turnsAvailable(false);
      expect(yield* Queue.clear(sent)).toEqual([]);

      state.interfaces = ONLINE;
      yield* TestClock.adjust("5 seconds");
      yield* turnsAvailable(true);
      expect((yield* Queue.take(sent)).packet).toMatchObject({ kind: "who" });
      yield* receive(here("a"));
      yield* seen((list) => list.length === 1);

      yield* Queue.clear(sent);
      yield* Scope.close(scope, Exit.void);
      expect((yield* Queue.clear(sent)).map(({ packet }) => packet)).toEqual([
        { v: 1, kind: "bye", id: beacon.id, port: 41773 },
      ]);
      yield* seen(isEmpty);
    }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
  );
});
