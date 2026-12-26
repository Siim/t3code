import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  type PeerLinkAskOpen,
  type PeerLinkAskOpened,
  type PeerLinkAskState,
  type PeerLinkCreateInput,
  PeerLinkError,
} from "@t3tools/contracts/peerLink";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Fiber from "effect/Fiber";
import type * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import { askingAddress } from "./http.ts";
import * as LinkAsks from "./LinkAsks.ts";
import * as PeerLinks from "./PeerLinks.ts";
import {
  descriptorOf,
  layerEnvironmentAuth,
  layerLinkingEnvironment,
} from "./PeerLinks.testkit.ts";

const URL_HERE = "http://192.168.1.20:3773";
const FROM = "192.168.1.30";
const laptop = descriptorOf("environment-laptop", "Laptop");

/** One environment that asks itself, so both sides of the exchange run. `between` can meddle. */
const makeAsks = Effect.fnUntraced(function* (
  between: {
    readonly question?: Partial<PeerLinkAskOpen>;
    readonly answer?: Partial<PeerLinkAskOpened>;
  } = {},
) {
  const linkedBack: Array<PeerLinkCreateInput> = [];
  const asked: Array<string> = [];
  const answer = Effect.fnUntraced(function* (path: string, body: HttpBody.HttpBody) {
    const payload =
      body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(body.body)) : {};
    return path.endsWith("/reveal")
      ? yield* asks.reveal(payload, FROM)
      : { ...(yield* asks.open({ ...payload, ...between.question }, FROM)), ...between.answer };
  });
  // The network is all that is missing: what it would ask goes straight to the service.
  const layerPeerLinks = Layer.effect(
    PeerLinks.PeerLinks,
    PeerLinks.PeerLinks.pipe(
      Effect.map((links) => ({
        ...links,
        httpClientFor: (address: string) =>
          HttpClient.make((request, url) => {
            asked.push(address);
            return answer(url.pathname, request.body).pipe(
              Effect.orDie,
              Effect.map((reply) => HttpClientResponse.fromWeb(request, Response.json(reply))),
            );
          }),
        linkUnlessLinked: (input: PeerLinkCreateInput) =>
          Effect.suspend(() => {
            linkedBack.push(input);
            return Effect.fail(new PeerLinkError({ reason: "unreachable", message: "recorded" }));
          }),
      })),
    ),
  );
  const context = yield* LinkAsks.layer.pipe(
    Layer.provide(layerPeerLinks),
    Layer.provideMerge(layerEnvironmentAuth("t3-link-asks-")),
    Layer.provide(layerLinkingEnvironment(laptop)),
    Layer.build,
  );
  const asks: LinkAsks.LinkAsks["Service"] = Context.get(context, LinkAsks.LinkAsks);
  const auth = Context.get(context, EnvironmentAuth.EnvironmentAuth);
  const shown = yield* Queue.unbounded<PairingGrantStore.BootstrapCredentialChange>();
  yield* Context.get(context, PairingGrantStore.PairingGrantStore).streamChanges.pipe(
    Stream.runForEach((change) => Queue.offer(shown, change)),
    Effect.forkScoped({ startImmediately: true }),
  );
  return { asks, asked, auth, linkedBack, shown };
});
const hash = (text: string) =>
  Digest.Digest.pipe(
    Effect.flatMap((digest) => digest.digest(Digest.sha256, new TextEncoder().encode(text))),
    Effect.map(Base64Url.encode),
  );

it.effect("both machines show one code, and an approval gives one link each way", () =>
  Effect.gen(function* () {
    const { asks, asked, auth, linkedBack, shown } = yield* makeAsks();
    const states = yield* Queue.unbounded<PeerLinkAskState>();
    const asking = yield* asks.ask({ url: URL_HERE, access: "auto" }).pipe(
      Stream.runForEach((state) => Queue.offer(states, state)),
      Effect.forkScoped({ startImmediately: true }),
    );

    const { verificationCode, ...rest } = yield* Queue.take(states);
    expect(rest).toEqual({});
    const change = yield* Queue.take(shown);
    if (change.type !== "pairingLinkUpserted") return yield* Effect.die(change);
    expect(change.pairingLink.connectDeviceRequest).toEqual({
      verificationCode,
      linkAccess: "auto",
      client: { label: "Laptop", deviceType: "desktop", ipAddress: FROM },
    });
    expect(yield* auth.approveConnectDevice(change.pairingLink.id)).toBe(true);
    const { pairingCode, ticket = "" } = yield* Queue.take(states);
    yield* Fiber.join(asking);
    // Only the opening question goes unencrypted, and the code is for the key both compared.
    const pin = /^[A-Z0-9]{12}\.([\w-]{44})$/.exec(pairingCode ?? "")?.[1];
    expect(asked).toEqual([URL_HERE, `https://192.168.1.20:3773/#${pin}`]);

    const [id = "", secret = ""] = ticket.split(".");
    const back = { id, port: 3773, pairingCode: "CODE" };
    yield* asks.back({ ...back, secret: "guess" }, FROM).pipe(Effect.flip);
    expect(linkedBack).toEqual([]);
    yield* asks.back({ ...back, secret }, FROM).pipe(Effect.flip);
    yield* asks.back({ ...back, secret }, FROM).pipe(Effect.flip);
    expect(linkedBack).toEqual([
      { url: `http://${FROM}:3773`, pairingCode: "CODE", access: "auto" },
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect.each<Parameters<typeof makeAsks>[0]>([
  { answer: { pin: "A".repeat(44) } },
  { question: { access: "full-access" } },
])("the codes differ when someone in between changes %j", (between) =>
  Effect.gen(function* () {
    const { asks, shown } = yield* makeAsks(between);
    const states = yield* Queue.unbounded<PeerLinkAskState>();
    yield* asks.ask({ url: URL_HERE, access: "read-only" }).pipe(
      Stream.runForEach((state) => Queue.offer(states, state)),
      Effect.forkScoped({ startImmediately: true }),
    );
    const { verificationCode } = yield* Queue.take(states);
    const change = yield* Queue.take(shown);
    if (change.type !== "pairingLinkUpserted") return yield* Effect.die(change);
    const request = change.pairingLink.connectDeviceRequest;
    expect(request?.verificationCode).toBeDefined();
    expect(request?.verificationCode).not.toBe(verificationCode);
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect("shows a stranger's request only so often, and not after a denial", () =>
  Effect.gen(function* () {
    const { asks, auth, shown } = yield* makeAsks();
    const secret = "secret";
    const question = {
      name: "Stranger",
      access: "full-access",
      commitment: yield* hash(secret),
    } as const;

    const first = yield* asks.open(question, FROM);
    yield* asks.reveal({ id: first.id, secret: "other" }, FROM).pipe(Effect.flip);
    expect(yield* auth.listPairingLinks()).toEqual([]);

    // Those nobody follows up make room again. One that was shown counts for longer.
    const flood = yield* Effect.forEach(
      Array.from({ length: 20 }),
      () => asks.open(question, FROM).pipe(Effect.option),
      { concurrency: "unbounded" },
    );
    expect(flood.filter(Option.isSome)).toHaveLength(7);
    const waiting = yield* asks
      .reveal({ id: first.id, secret }, FROM)
      .pipe(Effect.flip, Effect.forkScoped({ startImmediately: true }));
    const change = yield* Queue.take(shown);
    if (change.type !== "pairingLinkUpserted") return yield* Effect.die(change);
    yield* TestClock.adjust("15 seconds");
    const next = yield* asks.open(question, FROM);

    yield* auth.revokePairingLink(change.pairingLink.id);
    expect(yield* Fiber.join(waiting)).toMatchObject({ message: "Nobody approved the link." });
    yield* asks.reveal({ id: next.id, secret }, FROM).pipe(Effect.flip);
    yield* asks.open(question, FROM).pipe(Effect.flip);
    expect(yield* auth.listPairingLinks()).toEqual([]);
    yield* asks.open(question, "192.168.1.31");
    yield* TestClock.adjust("10 minutes");
    yield* asks.open(question, FROM);
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.each([
  { from: "192.168.1.30", headers: {}, address: "192.168.1.30" },
  { from: "::ffff:192.168.1.30", headers: {}, address: "192.168.1.30" },
  { from: "127.0.0.1", headers: {}, address: undefined },
  { from: "::1", headers: {}, address: undefined },
  { from: "203.0.113.7", headers: {}, address: undefined },
  { from: "192.168.1.30", headers: { origin: "http://192.168.1.30" }, address: undefined },
  { from: "172.17.0.2", headers: { "x-forwarded-for": "203.0.113.7" }, address: undefined },
])("takes requests to link only straight from the local network: $from $headers", (row) => {
  const request = { headers: row.headers, source: { remoteAddress: row.from } } as never;
  expect(askingAddress(request, row.from)).toBe(row.address);
});
