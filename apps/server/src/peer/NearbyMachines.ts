import * as NodeDgram from "node:dgram";

import { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { NearbyMachine } from "@t3tools/contracts/peerLink";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { readCapped } from "../mcp/McpClientOAuth.ts";
import { forkParked } from "../serverActivation.ts";
import { isPrivateNetworkAddress } from "../startupAccess.ts";
import * as PeerLinks from "./PeerLinks.ts";

/** Finds T3 Code servers on the local network with multicast DNS (RFC 6762), as Bonjour does. */
export class NearbyMachines extends Context.Service<
  NearbyMachines,
  {
    /** Every address a machine answers from, for as long as someone looks. */
    readonly find: Stream.Stream<NearbyMachine>;
  }
>()("t3/peer/NearbyMachines") {}

const GROUP = "224.0.0.251";
const PORT = 5353;
/** Anyone can answer, so no more than this many addresses are looked at. */
const MAX_ANSWERS = 32;
/** However many ask, one answer to the whole group serves them all. */
const ANSWER_GAP_MS = 1_000;

const name = (...labels: ReadonlyArray<string>) =>
  Buffer.from([...labels, ""].map((label) => String.fromCharCode(label.length) + label).join(""));
const numbers = (...values: ReadonlyArray<number>) =>
  Buffer.from(values.flatMap((value) => [value >> 8, value & 0xff]));
const record = (owner: Buffer, type: number, data: Buffer) =>
  Buffer.concat([owner, numbers(type, 1, 0, 120, data.length), data]);

const SERVICE = name("_t3code", "_tcp", "local");
const QUERY = Buffer.concat([numbers(0, 0, 1, 0, 0, 0), SERVICE, numbers(12, 1)]);

/** PTR, SRV and TXT records. They name a port and a random id, and nothing about the machine. */
const answerOf = (id: string, port: number) => {
  const instance = name(id, "_t3code", "_tcp", "local");
  return Buffer.concat([
    numbers(0, 0x8400, 0, 3, 0, 0),
    record(SERVICE, 12, instance),
    record(instance, 33, Buffer.concat([numbers(0, 0, port), name(id, "local")])),
    record(instance, 16, name()),
  ]);
};
const SAMPLE_ID = "########";
const SAMPLE_PORT = 0x2323;
const SAMPLE = answerOf(SAMPLE_ID, SAMPLE_PORT);
const ID_AT = SAMPLE.indexOf(SAMPLE_ID);
const PORT_AT = SAMPLE.indexOf(numbers(0, 0, SAMPLE_PORT)) + 4;

/** Only T3 Code uses this service, so a packet matches ours to the byte or is ignored. */
const readAnswer = (packet: Buffer) => {
  if (packet.length !== SAMPLE.length) return undefined;
  const id = packet.toString("latin1", ID_AT, ID_AT + SAMPLE_ID.length);
  const port = packet.readUInt16BE(PORT_AT);
  return packet.equals(answerOf(id, port)) ? { id, port } : undefined;
};

const decodeDescriptor = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ExecutionEnvironmentDescriptor),
);

type Send = (packet: Buffer) => void;

/** Hears what is sent to the group on the interface with this address, and sends to it there. */
const openSocket = (
  address: string,
  platform: NodeJS.Platform,
  onPacket: (packet: Buffer, from: string, send: Send) => void,
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      // The system's own Bonjour and other programs listen on this port too.
      const socket = NodeDgram.createSocket({ type: "udp4", reuseAddr: true });
      const send: Send = (packet) => socket.send(packet, PORT, GROUP, () => undefined);
      // A network that goes away must not end the server. The next socket tries again.
      socket.on("error", () => undefined);
      socket.on("message", (packet, from) => onPacket(packet, from.address, send));
      const ready = Promise.withResolvers<void>();
      socket.once("close", ready.resolve).once("error", () => ready.resolve());
      // On Linux, a socket on every address would take packets sent to the system's own Bonjour.
      socket.bind(PORT, platform === "linux" ? GROUP : undefined, () => {
        try {
          socket.addMembership(GROUP, address);
          socket.setMulticastInterface(address);
        } catch {
          // The address went away meanwhile.
        }
        ready.resolve();
      });
      return { socket, send, ready: ready.promise };
    }),
    ({ socket }) => Effect.sync(() => socket.close()).pipe(Effect.ignoreCause),
  ).pipe(
    Effect.tap(({ ready }) => Effect.promise(() => ready)),
    Effect.map(({ send }) => send),
  );

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const endpoints = yield* DirectEndpoints.DirectEndpoints;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const links = yield* PeerLinks.PeerLinks;
  const networkInterfaces = yield* HostProcess.NetworkInterfaces;
  const platform = yield* HostProcess.Platform;
  const id = yield* (yield* SecureRandom.SecureRandom)
    .randomBytes(SAMPLE_ID.length / 2)
    .pipe(Effect.map(Hex.encode), Effect.orDie);

  // Opened anew every minute, which also follows a new network and a computer that slept.
  const answerForAWhile = Effect.gen(function* () {
    const bound = yield* endpoints.resolveAvailable();
    for (const { kind, httpBaseUrl } of bound) {
      if (kind !== "lan") continue;
      const { hostname, port } = new URL(httpBaseUrl);
      const answer = answerOf(id, Number(port || 80));
      let answeredAt = Number.NEGATIVE_INFINITY;
      yield* openSocket(hostname, platform, (packet, _from, send) => {
        const now = performance.now();
        if (!packet.equals(QUERY) || now - answeredAt < ANSWER_GAP_MS) return;
        answeredAt = now;
        send(answer);
      });
    }
    yield* Effect.sleep("1 minute");
  }).pipe(Effect.scoped);
  // Only where someone turned network access on: macOS asks its user about multicast.
  if (links.disabled === undefined && !config.loopbackByDefault) {
    yield* forkParked(Effect.forever(answerForAWhile));
  }

  /** Anyone can answer, so no more of it is read than a descriptor may take. */
  const describe = (url: string) =>
    links
      .httpClientFor(url)
      .get(`${url}/.well-known/t3/environment`)
      .pipe(
        Effect.flatMap(({ stream }) => readCapped(stream)),
        Effect.flatMap(decodeDescriptor),
        Effect.timeout("3 seconds"),
      );

  const find: NearbyMachines["Service"]["find"] = Stream.callback((found) =>
    Effect.gen(function* () {
      const answers = yield* Queue.dropping<string>(MAX_ANSWERS);
      const seen = new Set<string>();
      const lan = DirectEndpoints.resolveBoundEndpoints({
        platform,
        host: "0.0.0.0",
        port: PORT,
        interfaces: networkInterfaces(),
      }).filter(({ kind }) => kind === "lan");
      const sends = yield* Effect.forEach(lan, ({ httpBaseUrl }) =>
        openSocket(new URL(httpBaseUrl).hostname, platform, (packet, from) => {
          const answer = readAnswer(packet);
          if (answer === undefined || answer.id === id || !isPrivateNetworkAddress(from)) return;
          const url = `http://${from}:${answer.port}`;
          if (seen.has(url) || seen.size >= MAX_ANSWERS) return;
          seen.add(url);
          Queue.offerUnsafe(answers, url);
        }),
      );
      // Wi-Fi loses multicast now and then, and a machine may start while someone looks.
      yield* Effect.sync(() => sends.forEach((send) => send(QUERY))).pipe(
        Effect.repeat(Schedule.spaced("2 seconds")),
        Effect.forkScoped,
      );
      yield* Stream.fromQueue(answers).pipe(
        Stream.mapEffect(
          (url) =>
            describe(url).pipe(
              Effect.map((environment) => {
                if (environment.environmentId === environmentId) return;
                Queue.offerUnsafe(found, {
                  environmentId: environment.environmentId,
                  label: environment.label.slice(0, 100).trim(),
                  machine: resolveEnvironmentMachineKind({ environment }),
                  url,
                });
              }),
              Effect.ignore,
            ),
          { concurrency: 8, unordered: true },
        ),
        Stream.runDrain,
      );
    }),
  );
  return NearbyMachines.of({ find: links.disabled === undefined ? find : Stream.empty });
});

export const layer = Layer.effect(NearbyMachines, make);
