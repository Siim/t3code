import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
  AuthStandardClientScopes,
  mcpClientScopes,
} from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as TestClock from "effect/testing/TestClock";

import * as LanHandshake from "./LanHandshake.ts";
import {
  deliver,
  type Machine,
  type MachineOptions,
  makeDisk,
  makeNetwork,
  type Network,
  startMachine,
  startRealMachine,
} from "./LanNetwork.testkit.ts";
import { LanStrangerError } from "./LanNetworkHttp.ts";
import { LAN_CONTROL_PATHS, LAN_PATHS, LAN_PORT } from "./LanProtocol.ts";

const POLL = "2 seconds";

const startAll = Effect.fnUntraced(function* (
  network: Network,
  options: Partial<Record<"a" | "b" | "c", Partial<MachineOptions>>> = {},
) {
  const a = yield* startMachine(network, "a", { address: "192.168.1.1", ...options.a });
  const b = yield* startMachine(network, "b", { address: "192.168.1.2", ...options.b });
  const c = yield* startMachine(network, "c", { address: "192.168.1.3", ...options.c });
  yield* a.when(({ machines }) => machines.length === 2);
  return { a, b, c };
});

/** `from` asks `others` in one go, and each one's code shows on both sides. */
const askAll = Effect.fnUntraced(function* (
  from: Machine,
  others: ReadonlyArray<Machine>,
  access: AuthMcpClientAccess = "full-access",
  backAccess: AuthMcpClientAccess | null = "full-access",
) {
  const [first, ...rest] = others.map((other) => `${other.environmentId}-start`);
  yield* from.lan.ask({ machineIds: [first!, ...rest], access, backAccess });
  for (const other of others) yield* from.asked(other.environmentId, "waiting");
});

const requestFrom = (machine: Machine, from: Machine) =>
  machine
    .when(({ requests }) => requests.some((other) => other.environmentId === from.environmentId))
    .pipe(
      Effect.map(({ requests }) =>
        requests.find((other) => other.environmentId === from.environmentId)!,
      ),
    );

const allow = Effect.fnUntraced(function* (
  machine: Machine,
  from: Machine,
  access: AuthMcpClientAccess = "full-access",
  backAccess: AuthMcpClientAccess | null = "full-access",
) {
  const { id } = yield* requestFrom(machine, from);
  yield* machine.lan.answer({ requestId: id, answer: { type: "allow", access, backAccess } });
  yield* TestClock.adjust(POLL);
  return yield* from.asked(machine.environmentId, "allowed");
});

const connect = Effect.fnUntraced(function* (from: Machine, to: Machine) {
  yield* askAll(from, [to]);
  const { id } = yield* allow(to, from);
  yield* from.lan.finish({ askIds: [id] });
});

const keyBetween = Effect.fnUntraced(function* (machine: Machine, other: Machine) {
  return yield* machine.identity.sharedKey(yield* other.identity.publicKey);
});

const introductionOf = Effect.fnUntraced(function* (
  machine: Machine,
  askId: string,
  change: object = {},
) {
  return {
    v: 1,
    askId,
    machine: {
      environmentId: machine.environmentId,
      label: "Introduced",
      os: "linux",
      publicKey: yield* machine.identity.publicKey,
      address: machine.address,
      port: LAN_PORT,
      access: "auto",
      ...change,
    },
  };
});

/** What `receiver` answers when `from` vouches for `machine`. */
const introduce = Effect.fnUntraced(function* (
  from: Machine,
  receiver: Machine,
  machine: Machine,
  askId: string,
  change?: object,
) {
  return yield* from.controls(
    receiver,
    LAN_CONTROL_PATHS.introduce,
    yield* introductionOf(machine, askId, change),
    yield* keyBetween(from, receiver),
  );
});

/** Whether neither machine kept anything that lets the other one in. */
const expectNothingBetween = (one: Machine, other: Machine) => {
  for (const [here, there] of [
    [one, other],
    [other, one],
  ] as const) {
    expect(here.disk.peers.has(there.environmentId)).toBe(false);
    expect(here.sessions.has(there.environmentId)).toBe(false);
    expect(here.disk.links.has(there.environmentId)).toBe(false);
    expect(here.reachesServerOf(there.environmentId)).toBe(false);
  }
};

describe("LanNetwork", () => {
  it.effect("links two machines both ways only after a person agreed on each", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { a, b } = yield* startAll(network);
      yield* askAll(a, [b], "approval-required", "auto");
      const shown = yield* requestFrom(b, a);
      const asked = yield* a.asked("b", "waiting");
      expect(asked.code).toMatch(/^\d{6}$/);
      expect(shown.code).toBe(asked.code);

      const key = yield* keyBetween(a, b);
      const agreed = a.controls(b, LAN_CONTROL_PATHS.agreed, { v: 1, askId: asked.id }, key);
      expect(yield* agreed).toBe("identity");

      // Whatever B's client sends, A gets no more than it asked for, and B no more than A offered.
      yield* allow(b, a, "full-access", "full-access");
      expect(yield* agreed).toEqual({ v: 1, access: "approval-required", backAccess: "auto" });
      const server = network.servers.get(`${b.address}:${LAN_PORT}`)!;
      expect(server.keyOf(a.environmentId, "control")).not.toBeNull();
      expect(server.keyOf(a.environmentId, "data")).toBeNull();

      // B gets access to A here, so a client that lacks it cannot finish, whoever asked.
      const finishWith = (access: AuthMcpClientAccess) =>
        a.lan.finish({ askIds: [asked.id] }, [AuthAccessWriteScope, ...mcpClientScopes(access)]);
      expect(yield* finishWith("read-only").pipe(Effect.flip)).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
      });
      expect(a.disk.peers.size + b.disk.peers.size).toBe(0);
      yield* finishWith("auto");
      expect(a.disk.links.get(b.environmentId)?.access).toBe("approval-required");
      expect(b.disk.links.get(a.environmentId)?.access).toBe("auto");
      expect(b.sessions.get(a.environmentId)).toBe("approval-required");
      expect(a.sessions.get(b.environmentId)).toBe("auto");
      expect(a.reachesServerOf("b") && b.reachesServerOf("a")).toBe(true);
      const { peers, requests } = yield* b.now;
      expect(peers).toMatchObject([{ access: "auto", granted: "approval-required" }]);
      expect(requests).toEqual([]);
    }),
  );

  it.effect("connects a group with one confirmation each, at the lower access", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { a, b, c } = yield* startAll(network);
      yield* askAll(a, [b, c]);
      expect((yield* requestFrom(b, a)).members).toEqual(["Machine c"]);
      const toB = yield* allow(b, a, "full-access");
      yield* a.lan.finish({ askIds: [toB.id] });
      expect((yield* b.now).peers).toHaveLength(1);

      // Allowed after the others were finished, so finishing it introduces it to them.
      const toC = yield* allow(c, a, "auto");
      yield* a.lan.finish({ askIds: [toC.id] });
      yield* b.linkedTo("a", "c");
      yield* c.linkedTo("a", "b");
      expect(b.disk.links.get(c.environmentId)?.access).toBe("auto");
      expect(c.disk.links.get(b.environmentId)?.access).toBe("auto");
      expect(b.sessions.get(c.environmentId)).toBe("auto");
      expect(b.disk.peers.get(c.environmentId)?.introducedBy).toBe("Machine a");
      expect(b.reachesServerOf("c") && c.reachesServerOf("b")).toBe(true);

      yield* a.lan.cancel({ askIds: [toB.id, toC.id] });
      const cleared = yield* a.now;
      expect(cleared.asks).toEqual([]);
      expect(cleared.peers).toHaveLength(2);
      expect(a.reachesServerOf("b") && b.reachesServerOf("a")).toBe(true);

      // B's person disconnects C, which C's request from A must not undo on C's side either.
      yield* b.lan.forget({ environmentId: c.environmentId });
      yield* c.when(({ peers }) => peers.length === 1);
      expect(yield* introduce(a, c, b, toC.id)).toBe("refused");
    }),
  );

  it.effect("joins a machine added later to the whole group with a single Allow", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { a, b, c } = yield* startAll(network);
      yield* askAll(a, [b, c]);
      const askIds = [(yield* allow(b, a)).id, (yield* allow(c, a)).id] as const;
      yield* a.lan.finish({ askIds });
      yield* b.linkedTo("a", "c");
      yield* c.linkedTo("a", "b");

      // Its ID sorts between theirs, so one of them calls it and it calls the other.
      const added = yield* startMachine(network, "bb", { address: "192.168.1.4" });
      yield* a.when(({ machines }) => machines.length === 3);
      yield* askAll(a, [added]);
      expect((yield* requestFrom(added, a)).members).toEqual(["Machine b", "Machine c"]);
      const { id } = yield* allow(added, a);
      yield* a.lan.finish({ askIds: [id] });
      yield* added.linkedTo("a", "b", "c");
      yield* b.linkedTo("a", "bb", "c");
      yield* c.linkedTo("a", "b", "bb");
      for (const old of [b, c]) {
        expect(old.disk.links.get(added.environmentId)?.access).toBe("full-access");
        expect(added.disk.links.get(old.environmentId)?.access).toBe("full-access");
        expect(old.reachesServerOf("bb") && added.reachesServerOf(old.environmentId)).toBe(true);
        expect(old.disk.peers.get(added.environmentId)?.introducedBy).toBe("Machine a");
      }
    }),
  );

  it.effect.each([
    ["full-access", "full-access", {}, { v: 1 }],
    ["auto", "full-access", {}, "refused"],
    ["full-access", "auto", {}, "refused"],
    // The administrator holds even a full-access link below full access here.
    ["full-access", "full-access", { maxRuntimeMode: "auto-accept-edits" }, "refused"],
  ] as const)(
    "takes a machine nobody here allowed only from one with full access both ways (%s, %s, %j)",
    ([access, backAccess, limits, answer]) =>
      Effect.gen(function* () {
        const network = yield* makeNetwork;
        const policy = { organization: "Acme", lockedSettings: [], limits };
        const { a, b, c } = yield* startAll(network, { b: { policy } });
        yield* askAll(a, [b]);
        const { id } = yield* allow(b, a, access, backAccess);
        yield* a.lan.finish({ askIds: [id] });
        expect(yield* introduce(a, b, c, id)).toEqual(answer);
      }),
  );

  it.effect("does not take one machine's word on a connection another opened in its name", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { a, b, c } = yield* startAll(network);
      yield* connect(a, b);
      yield* TestClock.adjust("5 minutes");
      const impostor = yield* startMachine(network, "a", { address: "192.168.1.66" });
      yield* impostor.when(({ machines }) => machines.some(({ id }) => id === "b-start"));
      yield* askAll(impostor, [b], "read-only", null);
      const { id } = yield* allow(b, impostor, "read-only", null);
      const key = yield* keyBetween(impostor, b);
      yield* impostor.controls(b, LAN_CONTROL_PATHS.agreed, { v: 1, askId: id }, key);
      yield* impostor.lan.cancel({ askIds: [id] });
      yield* b.when(({ requests }) => requests.length === 0);

      const server = network.servers.get(`${b.address}:${LAN_PORT}`)!;
      /** Over a connection from back then, which is still open. */
      const vouchFrom = Effect.fnUntraced(function* (machine: Machine, proven: Uint8Array) {
        const { status } = yield* deliver(server.control(a.environmentId, proven), {
          address: machine.address,
          path: LAN_CONTROL_PATHS.introduce,
          body: yield* introductionOf(c, id, { access: "full-access" }),
        });
        return status;
      });
      expect(yield* vouchFrom(impostor, key)).toBe(403);
      expect(yield* vouchFrom(a, yield* keyBetween(a, b))).toBe(200);
    }),
  );

  it.effect("gives an introduced machine's link code to nobody else allowed under its name", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { a, b, c } = yield* startAll(network);
      yield* connect(a, c);
      expect(yield* introduce(a, c, b, "any", { access: "full-access" })).toEqual({ v: 1 });
      const impostor = yield* startMachine(network, "b", { address: "192.168.1.66" });
      yield* impostor.when(({ machines }) => machines.some(({ id }) => id === "c-start"));
      yield* askAll(impostor, [c], "read-only", null);
      yield* allow(c, impostor, "read-only", null);
      const offer = { v: 1, linkCode: "x", access: "full-access" };
      const key = yield* keyBetween(impostor, c);
      expect(yield* impostor.controls(c, LAN_CONTROL_PATHS.link, offer, key)).toBe("refused");
    }),
  );

  it.effect("takes an introduction only for what the person allowed", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { a, b, c } = yield* startAll(network);
      const stranger = yield* startMachine(network, "d", { address: "192.168.1.4" });
      yield* a.when(({ machines }) => machines.length === 3);
      yield* askAll(a, [b, c]);
      const { id: askId } = yield* allow(b, a, "auto");
      const oneWay = yield* allow(c, a, "auto", null);
      yield* a.lan.finish({ askIds: [askId, oneWay.id] });

      // C allowed one way, so A did not introduce it, and C cannot use A.
      expect([a.reachesServerOf("c"), c.reachesServerOf("a")]).toEqual([true, false]);
      expect((yield* b.now).peers.map((peer) => peer.environmentId)).toEqual(["a"]);
      const toB = (machine: Machine, change?: object) => introduce(a, b, machine, askId, change);
      expect(yield* introduce(a, c, b, oneWay.id)).toBe("refused");
      expect(yield* toB(stranger)).toBe("refused");
      expect(yield* toB(c, { access: "full-access" })).toBe("refused");
      expect(yield* toB(c, { address: "example.com" })).toBe("refused");
      expect(yield* toB(a, { publicKey: yield* stranger.identity.publicKey })).toBe("refused");
      // C itself said no to being used both ways, so only its word would complete this.
      expect(yield* toB(c)).toEqual({ v: 1 });
      yield* TestClock.adjust("1 hour");
      expect(yield* toB(c)).toBe("refused");
      expectNothingBetween(b, c);
      expectNothingBetween(b, stranger);
    }),
  );

  it.effect("does not let an introduction replace the key of a machine it knows", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { a, b, c } = yield* startAll(network);
      yield* connect(c, b);
      const known = b.disk.peers.get(c.environmentId)!;
      yield* askAll(a, [b, c]);
      const { id: askId } = yield* allow(b, a);
      yield* a.lan.finish({ askIds: [askId] });
      const elsewhere = { address: "192.168.1.66" };
      const publicKey = yield* b.identity.publicKey;
      expect(yield* introduce(a, b, c, askId, { ...elsewhere, publicKey })).toBe("refused");
      expect(yield* introduce(a, b, c, askId, elsewhere)).toEqual({ v: 1 });
      expect(b.disk.peers.get(c.environmentId)).toEqual(known);
    }),
  );

  it.effect("lets nobody take over a connection unseen by claiming its environment ID", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { a, b, c } = yield* startAll(network);
      yield* connect(a, b);
      yield* connect(c, b);
      // Linked over another route, so B knows no key that D would have to hold.
      const now = yield* DateTime.now;
      const linked = EnvironmentId.make("d");
      b.disk.links.set(linked, {
        environmentId: linked,
        label: "Office PC",
        urls: ["https://office.example.ts.net"],
        access: "full-access",
        linkedAt: now,
        expiresAt: now,
        lastReachedAt: null,
        lastError: null,
      });
      const d = yield* startMachine(network, "d", { address: "192.168.1.4" });
      expect(yield* introduce(a, b, d, "any")).toBe("refused");

      yield* b.when(({ machines }) => machines.some(({ environmentId }) => environmentId === "d"));
      yield* askAll(b, [d]);
      expect((yield* b.asked("d", "waiting")).replaces).toBe("Office PC");
      yield* d.when(({ machines }) => machines.some(({ environmentId }) => environmentId === "b"));
      yield* askAll(d, [b]);
      expect((yield* requestFrom(b, d)).replaces).toBe("Office PC");
      const impostor = yield* startMachine(network, "c", { address: "192.168.1.66" });
      yield* impostor.when(({ machines }) => machines.some(({ id }) => id === "b-start"));
      yield* askAll(impostor, [b]);
      expect((yield* requestFrom(b, impostor)).replaces).toBe("Machine c");
      expect(b.disk.links.get(linked)?.urls).toEqual(["https://office.example.ts.net"]);
      expect(b.reachesServerOf("c")).toBe(true);
    }),
  );

  it.effect("brings a disconnected machine back only by a code, also after a restart", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const disk = makeDisk();
      const a = yield* startMachine(network, "a", { address: "192.168.1.1" });
      const c = yield* startMachine(network, "c", { address: "192.168.1.3" });
      const full = { access: "full-access" };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const b = yield* startMachine(network, "b", { address: "192.168.1.2", disk });
          yield* a.when(({ machines }) => machines.length === 2);
          yield* c.when(({ machines }) => machines.length === 2);
          yield* connect(a, b);
          // C asks by itself too, and that request must not outlive the disconnect.
          yield* askAll(c, [b]);
          const { id } = yield* requestFrom(b, c);
          yield* connect(a, c);
          yield* b.linkedTo("a", "c");
          yield* c.linkedTo("a", "b");

          yield* b.lan.forget({ environmentId: c.environmentId });
          yield* c.when(({ peers }) => peers.every((peer) => peer.environmentId !== "b"));
          expect((yield* b.now).requests).toEqual([]);
          const answer = { type: "allow", access: "auto", backAccess: null } as const;
          const late = b.lan.answer({ requestId: id, answer }).pipe(Effect.flip);
          expect((yield* late).reason).toBe("not_found");
          expect(yield* introduce(a, b, c, "any", full)).toBe("refused");
          expectNothingBetween(b, c);
        }),
      );
      const b = yield* startMachine(network, "b", { address: "192.168.1.2", disk });
      yield* b.when(({ peers }) => peers[0]?.reachable === true);
      expect(yield* introduce(a, b, c, "any", full)).toBe("refused");

      yield* TestClock.adjust(POLL);
      yield* c.asked("b", "expired");
      yield* connect(c, b);
      expect(b.disk.refusals.size).toBe(0);
      expect(yield* introduce(a, b, c, "any", full)).toEqual({ v: 1 });
      expect(b.reachesServerOf("c") && c.reachesServerOf("b")).toBe(true);
    }),
  );

  it.effect("does not finish an introduction once a person here blocked the machine", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { a, b, c } = yield* startAll(network);
      yield* connect(a, b);
      yield* askAll(c, [b]);
      const { id } = yield* requestFrom(b, c);
      const key = yield* keyBetween(c, b);
      const calls = yield* Queue.unbounded<{ path: string | undefined; answer: () => void }>();
      network.servers.set(`${c.address}:${LAN_PORT}`, {
        ask: () => undefined,
        keyOf: () => key,
        control: () => (request, response) => {
          const answer = () => {
            response.writeHead(200);
            response.end(`{"v":1,"linkCode":"x","access":"full-access"}`, () => undefined);
          };
          Queue.offerUnsafe(calls, { path: request.url, answer });
        },
      });
      network.redeemers.set("c", () => "full-access");
      expect(yield* introduce(a, b, c, "any", { access: "full-access" })).toEqual({ v: 1 });
      const offered = yield* Queue.take(calls);
      yield* b.lan.answer({ requestId: id, answer: { type: "block" } });
      offered.answer();
      // B hangs up, though everything it needs to connect is there.
      const next = yield* Queue.take(calls).pipe(Effect.raceFirst(b.linkedTo("c")));
      next?.answer();
      expect([offered.path, next?.path]).toEqual([
        LAN_CONTROL_PATHS.link,
        LAN_CONTROL_PATHS.forget,
      ]);
      expectNothingBetween(b, c);
    }),
  );

  it.effect("blocks the key and not the environment ID, which anyone can claim", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const b = yield* startMachine(network, "b", { address: "192.168.1.2" });
      const impostor = yield* startMachine(network, "a", { address: "192.168.1.66" });
      yield* impostor.when(({ machines }) => machines.length === 1);
      yield* b.when(({ machines }) => machines.length === 1);
      yield* askAll(impostor, [b]);
      const { id: requestId } = yield* requestFrom(b, impostor);
      yield* b.lan.answer({ requestId, answer: { type: "block" } });
      expect(yield* b.now).toMatchObject({ machines: [], blocked: [{ environmentId: "a" }] });

      // The real one is found, its request arrives, and it can be connected.
      const a = yield* startMachine(network, "a", { address: "192.168.1.1" });
      yield* a.when(({ machines }) => machines.length === 1);
      yield* b.when(({ machines }) => machines.length === 1);
      yield* askAll(a, [b]);
      yield* TestClock.adjust("5 minutes");
      yield* askAll(a, [b]);
      yield* impostor.lan.ask({ machineIds: ["b-start"], access: "auto", backAccess: null });
      expect(yield* impostor.asked("b", "waiting", "failed")).toMatchObject({ failure: "refused" });
      const { id } = yield* allow(b, a);
      yield* a.lan.finish({ askIds: [id] });
      expect(b.reachesServerOf("a")).toBe(true);
      expect((yield* b.now).blocked).toHaveLength(1);
    }),
  );

  it.effect("keeps a refusal until the request runs out, and tells a blocked machine nothing", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { a, b } = yield* startAll(network);
      const again = Effect.fnUntraced(function* () {
        yield* a.lan.ask({ machineIds: ["b-start"], access: "auto", backAccess: null });
        return yield* a.asked("b", "waiting", "failed");
      });
      yield* askAll(a, [b]);
      yield* b.lan.answer({
        requestId: (yield* requestFrom(b, a)).id,
        answer: { type: "decline" },
      });
      yield* TestClock.adjust(POLL);
      const declined = yield* a.asked("b", "declined");
      expect((yield* b.now).requests).toEqual([]);
      // Clearing the ask withdraws nothing: the refusal stays.
      yield* a.lan.cancel({ askIds: [declined.id] });
      expect(yield* again()).toMatchObject({ status: "failed", failure: "refused" });
      yield* TestClock.adjust("5 minutes");
      expect((yield* again()).status).toBe("waiting");

      yield* b.lan.answer({ requestId: (yield* requestFrom(b, a)).id, answer: { type: "block" } });
      yield* TestClock.adjust("10 minutes");
      expect(yield* again()).toMatchObject({ status: "failed", failure: "refused", code: null });
      expect((yield* b.now).requests).toEqual([]);

      yield* b.lan.unblock({ environmentId: a.environmentId });
      expect((yield* b.now).blocked).toEqual([]);
      expect((yield* again()).status).toBe("waiting");
    }),
  );

  it.effect("lets nothing happen after a request ran out", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { a, b } = yield* startAll(network);
      yield* askAll(a, [b]);
      const { id } = yield* allow(b, a);
      yield* TestClock.adjust("5 minutes");
      yield* a.asked("b", "expired");
      yield* b.when(({ requests }) => requests.length === 0);
      expect(yield* a.lan.finish({ askIds: [id] }).pipe(Effect.flip)).toMatchObject({
        reason: "expired",
      });
      const key = yield* keyBetween(a, b);
      const late = a.controls(
        b,
        LAN_CONTROL_PATHS.complete,
        { v: 1, askId: id, linkCode: "x" },
        key,
      );
      expect(yield* late).toBe("identity");
      expectNothingBetween(a, b);
    }),
  );

  it.effect("never shows a request whose key is not the one it committed to", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { a, b, c } = yield* startAll(network);
      const other = yield* c.identity.publicKey;
      network.tamper = (call, forward) =>
        forward(
          call.path === LAN_PATHS.reveal
            ? { ...call, body: { ...(call.body as object), publicKey: other } }
            : call,
        );
      yield* a.lan.ask({ machineIds: ["b-start"], access: "auto", backAccess: null });
      expect(yield* a.asked("b", "failed")).toMatchObject({ failure: "refused", code: null });

      // Nor does the asker go on when another machine answers than the one picked.
      network.tamper = (call, forward) =>
        forward(call).pipe(
          Effect.map((reply) =>
            call.path === LAN_PATHS.ask ? { ...(reply as object), environmentId: "c" } : reply,
          ),
        );
      yield* a.lan.cancel({ askIds: [(yield* a.asked("b", "failed")).id] });
      yield* a.lan.ask({ machineIds: ["b-start"], access: "auto", backAccess: null });
      expect(yield* a.asked("b", "failed")).toMatchObject({ failure: "identity", code: null });
      expect((yield* b.now).requests).toEqual([]);
    }),
  );

  it.effect("does not give an answer to a request that took the place of the one shown", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { a, b, c } = yield* startAll(network);
      yield* askAll(a, [b]);
      const { id: askId } = yield* a.asked("b", "waiting");
      const shown = yield* requestFrom(b, a);

      // Anyone on the network can read the ask's ID, withdraw it, and send a request under it.
      const { ask } = network.servers.get(`${b.address}:${LAN_PORT}`)!;
      const send = (path: string, body: object) =>
        deliver(ask, { address: c.address, path, body: { v: 1, askId, ...body } }).pipe(
          Effect.map(({ status }) => status),
        );
      const open = {
        v: 1,
        askId,
        environmentId: a.environmentId,
        label: shown.label,
        os: "linux",
        port: LAN_PORT,
        access: "full-access",
        backAccess: null,
        members: [],
      } as const;
      const key = { publicKey: yield* c.identity.publicKey, nonce: "A".repeat(43) };
      const commitment = yield* LanHandshake.commitmentOf(open, key).pipe(
        Effect.provide(NodeCrypto.layer),
      );
      expect(yield* send(LAN_PATHS.withdraw, {})).toBe(200);
      expect(yield* send(LAN_PATHS.ask, { ...open, commitment })).toBe(200);
      expect(yield* send(LAN_PATHS.reveal, key)).toBe(200);

      const answer = { type: "allow", access: "full-access", backAccess: null } as const;
      const refused = b.lan.answer({ requestId: shown.id, answer }).pipe(Effect.flip);
      expect((yield* refused).reason).toBe("not_found");
      expect((yield* b.now).requests).toMatchObject([{ status: "pending" }]);
    }),
  );

  it.effect("shows different codes when somebody in between uses keys of their own", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { a, b, c } = yield* startAll(network);
      const other = yield* c.identity.publicKey;
      network.tamper = (call, forward) =>
        forward(call).pipe(
          Effect.map((reply) =>
            call.path === LAN_PATHS.ask ? { ...(reply as object), publicKey: other } : reply,
          ),
        );
      yield* askAll(a, [b]);
      expect((yield* a.asked("b", "waiting")).code).not.toBe((yield* requestFrom(b, a)).code);
      // Confirmed anyway, the key that answers is still not the one behind A's code.
      const { id } = yield* allow(b, a);
      yield* a.lan.finish({ askIds: [id] });
      expect(yield* a.asked("b", "failed")).toMatchObject({ failure: "identity" });
      expectNothingBetween(a, b);
    }),
  );

  it.effect("gives nothing to a machine that only claims a person allowed it", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { a, b } = yield* startAll(network);
      network.tamper = (call, forward) =>
        call.path === LAN_PATHS.status
          ? Effect.succeed({ v: 1, status: "allowed" })
          : forward(call);
      yield* askAll(a, [b]);
      yield* TestClock.adjust(POLL);
      const { id } = yield* a.asked("b", "allowed");
      yield* a.lan.finish({ askIds: [id] });
      yield* a.asked("b", "failed");
      expectNothingBetween(a, b);
    }),
  );

  it.effect("gives a confirmed machine no more than it was offered", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { a, b } = yield* startAll(network);
      yield* askAll(a, [b], "full-access", "read-only");
      const { id } = yield* allow(b, a);
      const at = `${b.address}:${LAN_PORT}`;
      network.servers.set(at, {
        ...network.servers.get(at)!,
        control: () => (_request, response) => {
          response.writeHead(200);
          response.end(
            `{"v":1,"access":"full-access","backAccess":"full-access"}`,
            () => undefined,
          );
        },
      });
      yield* a.lan.finish({ askIds: [id] });
      expect(yield* a.asked("b", "failed")).toMatchObject({ failure: "link_failed" });
      expect(a.minted).toEqual([]);
    }),
  );

  it.effect("limits how often strangers can try for a matching code", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { b } = yield* startAll(network);
      const server = network.servers.get(`${b.address}:${LAN_PORT}`)!;
      let sent = 0;
      const open = (address: string, environmentId = `asker-${sent}`) =>
        deliver(server.ask, {
          address,
          path: LAN_PATHS.ask,
          body: {
            v: 1,
            askId: `ask-${++sent}`,
            commitment: "A".repeat(43),
            environmentId,
            label: "Asker",
            os: "linux",
            port: LAN_PORT,
            access: "auto",
            backAccess: null,
            members: [],
          },
        }).pipe(Effect.map(({ status }) => status));
      /** Opens and gives up right away, which is how one would try codes without being seen. */
      const probe = Effect.fnUntraced(function* (address: string) {
        const status = yield* open(address);
        const body = { v: 1, askId: `ask-${sent}` };
        yield* deliver(server.ask, { address, path: LAN_PATHS.withdraw, body });
        return status;
      });
      const probes = (count: number, address: string) =>
        Effect.forEach(Array.from({ length: count }), () => probe(address));

      expect(yield* open("10.0.0.1")).toBe(200);
      expect(yield* open("10.0.0.1")).toBe(429);
      expect(yield* open("10.0.0.3", "b")).toBe(403);
      for (const host of [2, 3, 4, 5]) expect(yield* open(`10.0.0.${host}`)).toBe(200);
      expect(yield* open("10.0.0.6")).toBe(429);

      // Nobody showed a key, so nobody here saw a request, and all five slots are free again.
      yield* TestClock.adjust("30 seconds");
      expect((yield* b.now).requests).toEqual([]);
      yield* TestClock.adjust("5 minutes");
      const four = [200, 200, 200, 200, 429];
      expect(yield* probes(5, "10.0.0.1")).toEqual(four);
      expect(yield* probes(5, "10.0.0.2")).toEqual(four);
      // Two addresses cannot keep a third out, but all of them together get twelve guesses.
      expect(yield* probes(5, "10.0.0.3")).toEqual(four);
      expect(yield* probe("10.0.0.4")).toBe(429);
      yield* TestClock.adjust("5 minutes");
      expect(yield* probe("10.0.0.1")).toBe(200);
    }),
  );

  it.effect.each([
    ["a page's origin", { origin: "http://192.168.1.9" }],
    ["a host name", { host: `lan.example.com:${LAN_PORT}` }],
    ["a form's content type", { "content-type": "text/plain" }],
  ] as const)("refuses a request with %s", ([, headers]) =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { b } = yield* startAll(network);
      const { ask } = network.servers.get(`${b.address}:${LAN_PORT}`)!;
      const status = { address: "10.0.0.1", path: LAN_PATHS.status, body: { v: 1, askId: "x" } };
      expect((yield* deliver(ask, status)).status).toBe(200);
      expect((yield* deliver(ask, { ...status, headers })).status).toBe(403);
    }),
  );

  it.effect.each(["a", "b"] as const)("leaves nothing half open when %s cannot link", (failing) =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { a, b } = yield* startAll(network);
      (failing === "a" ? a : b).failing.links = true;
      yield* askAll(a, [b]);
      const { id } = yield* allow(b, a);
      yield* a.lan.finish({ askIds: [id] });
      expect(yield* a.asked("b", "failed")).toMatchObject({ failure: "link_failed" });
      yield* b.when(({ peers }) => peers.length === 0);
      yield* b.unlinkedFrom("a");
      expectNothingBetween(a, b);
    }),
  );

  it.effect("forgetting a machine cuts both sides", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { a, b } = yield* startAll(network);
      yield* connect(a, b);
      yield* a.lan.forget({ environmentId: b.environmentId });
      yield* b.when(({ peers }) => peers.length === 0);
      yield* b.unlinkedFrom("a");
      expectNothingBetween(a, b);
      expect(a.disconnected).toContain(b.environmentId);
      expect(b.disconnected).toContain(a.environmentId);
      expect(a.forwards.size + b.forwards.size).toBe(0);
    }),
  );

  it.effect("asks a machine anew that disconnected this one while it was away", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const disk = makeDisk();
      const a = yield* startMachine(network, "a", { address: "192.168.1.1" });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const b = yield* startMachine(network, "b", { address: "192.168.1.2", disk });
          yield* a.when(({ machines }) => machines.length === 1);
          yield* connect(a, b);
        }),
      );
      yield* a.lan.forget({ environmentId: EnvironmentId.make("b") });
      const b = yield* startMachine(network, "b", { address: "192.168.1.2", disk });
      const { machines, peers } = yield* b.when((snapshot) => snapshot.machines.length === 1);
      expect(machines).toMatchObject([{ environmentId: "a", connected: false }]);
      expect(peers).toMatchObject([{ environmentId: "a", reachable: false }]);
      yield* connect(b, a);
      yield* b.when((snapshot) => snapshot.machines[0]?.connected === true);
      expect(a.reachesServerOf("b") && b.reachesServerOf("a")).toBe(true);
    }),
  );

  it.effect("introduces a machine that slept while another one joined, once it is back", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const disk = makeDisk();
      const a = yield* startMachine(network, "a", { address: "192.168.1.1" });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const b = yield* startMachine(network, "b", { address: "192.168.1.2", disk });
          yield* a.when(({ machines }) => machines.length === 1);
          yield* connect(a, b);
        }),
      );
      const c = yield* startMachine(network, "c", { address: "192.168.1.3" });
      yield* a.when(({ machines }) => machines.length === 1);
      yield* connect(a, c);
      const b = yield* startMachine(network, "b", { address: "192.168.1.7", disk });
      yield* a.when(({ machines }) => machines.length === 2);
      yield* TestClock.adjust("5 minutes");
      yield* b.linkedTo("c");
      yield* c.linkedTo("a", "b");
      expect(b.reachesServerOf("c") && c.reachesServerOf("b")).toBe(true);
    }),
  );

  it.effect("finds a machine whose firewall lets calls in only after a while", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      let open = false;
      network.tamper = (call, forward) =>
        open || call.path !== LAN_PATHS.hello
          ? forward(call)
          : Effect.fail(new LanStrangerError({ reason: "unreachable" }));
      const a = yield* startMachine(network, "a", { address: "192.168.1.1" });
      yield* startMachine(network, "b", { address: "192.168.1.2" });
      yield* TestClock.adjust("10 minutes");
      expect((yield* a.now).machines).toEqual([]);
      open = true;
      yield* TestClock.adjust("1 minute");
      yield* a.when(({ machines }) => machines.length === 1);
    }),
  );

  it.effect("renews links in both directions before they run out unused", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { a, b } = yield* startAll(network);
      yield* connect(a, b);
      const soon = DateTime.add(yield* DateTime.now, { days: 14 });
      const sides = [
        [a, b],
        [b, a],
      ] as const;
      for (const [here, there] of sides) {
        const link = here.disk.links.get(there.environmentId)!;
        here.disk.links.set(there.environmentId, { ...link, expiresAt: soon });
      }
      yield* TestClock.adjust("5 minutes");
      for (const [here, there] of sides) {
        yield* here.renewedWith(there.environmentId);
        const { expiresAt } = here.disk.links.get(there.environmentId)!;
        expect(DateTime.isGreaterThan(expiresAt, soon)).toBe(true);
      }
    }),
  );

  it.effect("switched off, it refuses strangers and keeps connected machines", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const { a, b, c } = yield* startAll(network);
      yield* connect(a, b);
      yield* askAll(c, [b]);
      yield* b.settings.updateSettings({ enableLanDiscovery: false });
      const off = yield* b.when(({ discovery }) => discovery === "off");
      expect(off).toMatchObject({ machines: [], requests: [], peers: [{ environmentId: "a" }] });
      expect(a.reachesServerOf("b") && b.reachesServerOf("a")).toBe(true);
      const { ask } = network.servers.get(`${b.address}:${LAN_PORT}`)!;
      const hello = { address: c.address, path: LAN_PATHS.hello };
      expect((yield* deliver(ask, hello)).status).toBe(403);
      const refused = b.lan.ask({ machineIds: ["c-start"], access: "auto", backAccess: null });
      expect((yield* refused.pipe(Effect.flip)).reason).toBe("disabled");
      yield* c.when(({ machines }) => machines.every((machine) => machine.environmentId !== "b"));

      yield* b.settings.updateSettings({ enableLanDiscovery: true });
      yield* c.when(({ machines }) => machines.some((machine) => machine.environmentId === "b"));
      expect((yield* deliver(ask, hello)).status).toBe(200);
    }),
  );

  it.effect.each([
    [
      "policy",
      {
        policy: { organization: "Acme", lockedSettings: [], limits: { linkedEnvironments: false } },
      },
    ],
    [
      "policy",
      { policy: { organization: "Acme", lockedSettings: [], limits: { clients: ["desktop"] } } },
    ],
    ["off", { env: { T3CODE_LAN_DISCOVERY: "0" } }],
    ["off", { devUrl: new URL("http://localhost:5733") }],
    ["unavailable", { kernelRelease: "4.4.0-19041-Microsoft" }],
    ["unavailable", { files: { "/.dockerenv": "" } }],
    ["unavailable", { files: { "/proc/cpuinfo": "flags\t\t: fpu sse2 hypervisor\n" } }],
  ] as const)("listens to nobody when it may not run (%s)", ([discovery, options]) =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const disk = makeDisk();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { a, b } = yield* startAll(network, { b: { disk } });
          yield* connect(a, b);
        }),
      );
      const shut = yield* startMachine(network, "b", { address: "192.168.1.2", disk, ...options });
      // Listed, so it can still be forgotten.
      expect(yield* shut.now).toMatchObject({
        discovery,
        peers: [{ environmentId: "a", reachable: false }],
      });
      expect(network.servers.size).toBe(0);
      expect(shut.forwards.size).toBe(0);
    }),
  );

  it.effect("comes back after a restart, and follows a machine only where its key answers", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const disk = makeDisk();
      const b = yield* startMachine(network, "b", { address: "192.168.1.2" });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const a = yield* startMachine(network, "a", { address: "192.168.1.1", disk });
          yield* a.when(({ machines }) => machines.length === 1);
          yield* connect(a, b);
        }),
      );
      const url = disk.links.get(b.environmentId)!.urls[0]!;
      // Something took the saved port, and A came back at another address.
      const a = yield* startMachine(network, "a", {
        address: "192.168.1.7",
        disk,
        takenPorts: [Number(new URL(url).port)],
      });
      // A client drops the computers that are missing from the first snapshot it gets.
      expect((yield* a.now).peers).toHaveLength(1);
      yield* a.when(({ peers }) => peers[0]?.reachable === true);
      const moved = disk.links.get(b.environmentId)!.urls;
      expect(moved).toHaveLength(1);
      expect(moved).not.toContain(url);
      expect(a.reachesServerOf("b")).toBe(true);
      yield* b.when(() => b.disk.peers.get(a.environmentId)?.address === "192.168.1.7");
      expect(b.reachesServerOf("a")).toBe(true);

      // Another machine says it is A. Its key says otherwise.
      yield* startMachine(network, "a", { address: "192.168.1.66" });
      yield* TestClock.adjust("5 minutes");
      yield* b.when(({ peers }) => peers[0]?.reachable === true);
      expect(b.disk.peers.get(EnvironmentId.make("a"))?.address).toBe("192.168.1.7");
    }),
  );

  it.effect("works with the real channel, keys, sessions and links", () =>
    Effect.gen(function* () {
      const network = yield* makeNetwork;
      const a = yield* startRealMachine(network, "a");
      const b = yield* startRealMachine(network, "b");
      yield* a.when(({ machines }) => machines.length === 1);
      yield* a.lan.ask({
        machineIds: ["b-start"],
        access: "full-access",
        backAccess: "full-access",
      });
      const { id, code } = yield* a.asked("b", "waiting");
      const { requests } = yield* b.when((snapshot) => snapshot.requests.length === 1);
      expect(requests[0]!.code).toBe(code);
      yield* b.lan.answer({
        requestId: requests[0]!.id,
        answer: { type: "allow", access: "full-access", backAccess: "auto" },
      });

      // Allowed, but not confirmed at A: its key opens the control channel and not B's server.
      const address = (yield* SubscriptionRef.get(network.announced)).get("b")!;
      const target = {
        from: a.environmentId,
        to: b.environmentId,
        key: yield* a.identity.sharedKey(yield* b.identity.publicKey),
      };
      const early = yield* a.channel.forward({
        ...target,
        preferredPort: null,
        addresses: () => [address],
      });
      const descriptor = HttpClient.get(
        `http://127.0.0.1:${early.port}/.well-known/t3/environment`,
      ).pipe(
        Effect.map(({ status }) => status),
        Effect.orElseSucceed(() => "refused"),
      );
      expect(yield* descriptor).toBe("refused");
      const agreed = yield* a.channel.call({
        ...target,
        addresses: [address],
        path: LAN_CONTROL_PATHS.agreed,
        body: { v: 1, askId: id },
      });
      expect(agreed).toEqual({ v: 1, access: "full-access", backAccess: "auto" });

      yield* TestClock.adjust(POLL);
      yield* a.asked("b", "allowed");
      yield* a.lan.finish({ askIds: [id] });
      yield* a.asked("b", "connected");
      expect(yield* descriptor).toBe(200);
      expect((yield* a.links.resolve(b.environmentId)).link.access).toBe("full-access");
      yield* b.linkedTo("a");
      expect((yield* b.links.resolve(a.environmentId)).link.access).toBe("auto");

      const pairing = yield* a.pairing.request(
        { environmentId: b.environmentId },
        { sessionId: AuthSessionId.make("app-at-a"), scopes: AuthStandardClientScopes },
      );
      if (pairing.type !== "credential") return yield* Effect.die(pairing);
      yield* b.auth.createBrowserSession(pairing.credential, { deviceType: "desktop" });
      // The link and the app, which could both reach B's server some other way.
      expect(yield* b.auth.listSessions()).toHaveLength(2);

      yield* a.lan.forget({ environmentId: b.environmentId });
      yield* b.when(({ peers }) => peers.length === 0);
      expect(yield* descriptor).toBe("refused");
      expect(yield* a.auth.listSessions()).toEqual([]);
      expect(yield* b.auth.listSessions()).toEqual([]);
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );
});
