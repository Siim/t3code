import {
  type AuthEnvironmentScope,
  type EnvironmentAuthorizationError,
  mcpClientScopes,
} from "@t3tools/contracts/auth";
import {
  type LanAnswerInput,
  type LanAskInput,
  type LanCancelInput,
  LanError,
  type LanFinishInput,
  type LanForgetInput,
  type LanSnapshot,
  type LanUnblockInput,
} from "@t3tools/contracts/lan";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { rpcAuthorizationError } from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import { isLinuxVirtualMachine } from "../environment/ServerEnvironmentMachine.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LanBeacon from "./LanBeacon.ts";
import * as LanChannel from "./LanChannel.ts";
import * as LanNetworkAsks from "./LanNetworkAsks.ts";
import { CallStranger, LanStrangerError, toListener } from "./LanNetworkHttp.ts";
import * as LanNetworkLinks from "./LanNetworkLinks.ts";
import * as LanNetworkRequests from "./LanNetworkRequests.ts";
import {
  initialState,
  type LanNetworkState,
  snapshotOf,
  withEntries,
  withEntry,
} from "./LanNetworkState.ts";
import { LAN_PATHS, LanHello } from "./LanProtocol.ts";

/**
 * Finds other T3 Code machines on the local network and connects to them once a person on each
 * side agrees. It ends in ordinary peer links, over an encrypted channel (`LanChannel`).
 */
export class LanNetwork extends Context.Service<
  LanNetwork,
  {
    /** The current state once the saved machines are read, then every change. */
    readonly changes: Stream.Stream<LanSnapshot>;
    /** Sends a request to each machine. How each one goes is on its ask in the snapshot. */
    readonly ask: (input: LanAskInput) => Effect.Effect<void, LanError>;
    /**
     * The person confirmed the codes: makes the links, then introduces the machines to each other.
     * Letting a machine in takes holding what it gets, as asking did, so a client's `scopes` must
     * cover what each ask offered back.
     */
    readonly finish: (
      input: LanFinishInput,
      scopes?: ReadonlyArray<AuthEnvironmentScope>,
    ) => Effect.Effect<void, LanError | EnvironmentAuthorizationError>;
    readonly cancel: (input: LanCancelInput) => Effect.Effect<void, LanError>;
    readonly answer: (input: LanAnswerInput) => Effect.Effect<void, LanError>;
    readonly unblock: (input: LanUnblockInput) => Effect.Effect<void, LanError>;
    readonly forget: (input: LanForgetInput) => Effect.Effect<void, LanError>;
  }
>()("t3/lan/LanNetwork") {}

/**
 * `0` keeps this server off the local network whatever its settings say. `1` turns it on where it is
 * otherwise off: for a dev server, which must not answer for the real one, and where the network
 * may not be the person's own.
 */
const LAN_DISCOVERY_ENV = "T3CODE_LAN_DISCOVERY";

/** Catches what no beacon tells: a machine that went to sleep, or one that is not announcing. */
const CHECK_INTERVAL = "5 minutes";
const LISTEN_RETRY_INTERVAL = "1 minute";
/** How often a machine that was found is asked for its name again. */
const NAME_INTERVAL = "5 minutes";
const GREETING_RETRY = Schedule.min([
  Schedule.exponential("2 seconds"),
  Schedule.spaced("1 minute"),
]);

const decodeHello = Schema.decodeUnknownEffect(LanHello);

/**
 * WSL and containers sit behind their host's own network, which multicast does not cross. Another
 * virtual machine's network can be its hosting provider's, as `DirectEndpoints` assumes too.
 */
const isOffOwnNetwork = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "linux") return false;
  if ((yield* HostProcess.KernelRelease).toLowerCase().includes("microsoft")) return true;
  if (yield* isLinuxVirtualMachine()) return true;
  const fileSystem = yield* FileSystem.FileSystem;
  const marks = yield* Effect.forEach(["/.dockerenv", "/run/.containerenv"], (path) =>
    fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false)),
  );
  return marks.includes(true);
});

const make = Effect.gen(function* () {
  const beacon = yield* LanBeacon.LanBeacon;
  const channel = yield* LanChannel.LanChannel;
  const config = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const hostEnvironment = yield* HostProcess.Environment;
  const callStranger = yield* CallStranger;

  const variable = hostEnvironment[LAN_DISCOVERY_ENV];
  const { managedPolicy } = serverSettings;
  const shut =
    managedCapabilityDenial(managedPolicy, "linkedEnvironments") !== undefined ||
    managedCapabilityDenial(managedPolicy, "remoteClients") !== undefined
      ? "policy"
      : variable === "0" || (config.devUrl !== undefined && variable !== "1")
        ? "off"
        : variable !== "1" && (yield* isOffOwnNetwork)
          ? "unavailable"
          : null;

  const state = yield* SubscriptionRef.make<LanNetworkState>(initialState(shut));
  const links = yield* LanNetworkLinks.make(state);
  const asks = yield* LanNetworkAsks.make(state, links);
  const requests = yield* LanNetworkRequests.make(state, links);
  const serving = yield* FiberSet.make<void>();
  const runRequest = yield* FiberSet.runtime(serving)<never>();
  const { self } = links;

  const watch = <A>(select: (state: LanNetworkState) => A) =>
    SubscriptionRef.changes(state).pipe(Stream.map(select), Stream.changes);

  /** Listens until it is interrupted, trying again while no port can be opened. */
  const listen = channel
    .listen({
      ask: toListener(runRequest, requests.fromStranger),
      control: (from, key) => toListener(runRequest, requests.fromMachine(from, key)),
      keyOf: requests.keyOf,
    })
    .pipe(
      Effect.tapError((cause) =>
        SubscriptionRef.update(state, (now) => ({ ...now, listenFailed: true })).pipe(
          Effect.andThen(Effect.logWarning("Could not listen on the local network", { cause })),
        ),
      ),
      // oxlint-disable-next-line t3code/no-unbounded-retry -- a port may free up at any time; turning the feature off or stopping the server interrupts it
      Effect.retry(Schedule.spaced(LISTEN_RETRY_INTERVAL)),
      Effect.flatMap(({ port }) =>
        SubscriptionRef.update(state, (now) => ({ ...now, listenFailed: false, port })),
      ),
      Effect.andThen(links.checkAll),
      Effect.andThen(Effect.never),
      Effect.scoped,
      Effect.ensuring(SubscriptionRef.update(state, (now) => ({ ...now, port: null }))),
    );

  // Untraced, as it can go on for as long as the machine is heard.
  const greet = Effect.fnUntraced(function* (sighting: LanBeacon.LanSighting) {
    const hello = yield* callStranger({ target: sighting, path: LAN_PATHS.hello }).pipe(
      Effect.flatMap(decodeHello),
      Effect.filterOrFail(
        ({ id }) => id === sighting.id,
        () => new LanStrangerError({ reason: "incompatible" }),
      ),
      // oxlint-disable-next-line t3code/no-unbounded-retry -- its firewall may ask a person first, which takes any time; it ends when the machine is no longer heard
      Effect.retry(GREETING_RETRY),
    );
    yield* SubscriptionRef.update(state, (now) =>
      now.sighted.get(sighting.id)?.sighting === sighting
        ? { ...now, sighted: withEntry(now.sighted, sighting.id, { sighting, hello }) }
        : now,
    );
    return hello.environmentId;
  });

  /** Asks each newly heard machine who it is, and drops those that went quiet. */
  const followSightings = Effect.gen(function* () {
    const greeting = yield* FiberMap.make<string>();
    yield* beacon.sightings.pipe(
      Stream.runForEach((sightings) =>
        Effect.gen(function* () {
          const heard = new Map(sightings.map((sighting) => [sighting.id, sighting]));
          const { fresh, gone } = yield* SubscriptionRef.modify(state, (now) => {
            const kept = withEntries(now.sighted, ({ sighting }) => {
              const latest = heard.get(sighting.id);
              return latest?.address === sighting.address && latest.port === sighting.port;
            });
            const fresh = [...heard.values()].filter(({ id }) => id !== beacon.id && !kept.has(id));
            return [
              {
                fresh,
                gone: [...now.sighted.values()].filter(({ sighting: { id } }) => !heard.has(id)),
              },
              {
                ...now,
                sighted: new Map([
                  ...kept,
                  // One on two networks changes its address now and then, and stays who it was.
                  ...fresh.map((sighting) => {
                    const hello = now.sighted.get(sighting.id)?.hello ?? null;
                    return [sighting.id, { sighting, hello }] as const;
                  }),
                ]),
              },
            ];
          });
          for (const { sighting, hello } of gone) {
            yield* FiberMap.remove(greeting, sighting.id);
            if (hello !== null) yield* links.check(hello.environmentId);
          }
          for (const sighting of fresh) {
            yield* FiberMap.run(
              greeting,
              sighting.id,
              greet(sighting).pipe(
                Effect.flatMap(links.check),
                Effect.andThen(greet(sighting).pipe(Effect.delay(NAME_INTERVAL), Effect.forever)),
              ),
            );
          }
        }),
      ),
    );
  }).pipe(
    Effect.scoped,
    Effect.ensuring(SubscriptionRef.update(state, (now) => ({ ...now, sighted: new Map() }))),
  );

  const setEnabled = Effect.fn("LanNetwork.setEnabled")(function* (enabled: boolean) {
    yield* SubscriptionRef.update(state, (now) =>
      enabled
        ? { ...now, enabled }
        : {
            ...now,
            enabled,
            requests: withEntries(now.requests, ({ phase }) => phase === "completed"),
            introductions: new Map(),
          },
    );
    if (!enabled) yield* asks.withdrawAll;
  });

  const start = Effect.gen(function* () {
    yield* links
      .load(shut === null)
      .pipe(Effect.retry({ times: 3, schedule: Schedule.exponential("1 second") }));
    if (shut !== null) return;
    yield* links.openSaved();
    const settings = yield* serverSettings.subscribeChanges;
    const wanted = yield* serverSettings.getSettings.pipe(
      Effect.map((now) => now.enableLanDiscovery),
      Effect.catch((cause) =>
        Effect.logWarning("Settings could not be read, so local discovery stays off", {
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
    yield* Stream.succeed(wanted).pipe(
      Stream.concat(settings.pipe(Stream.map((now) => now.enableLanDiscovery))),
      Stream.changes,
      Stream.runForEach(setEnabled),
      Effect.forkScoped,
    );
    yield* beacon.available.pipe(
      Stream.runForEach((multicast) =>
        SubscriptionRef.update(state, (now) => ({ ...now, multicast })),
      ),
      Effect.forkScoped,
    );
    const listening = yield* FiberHandle.make();
    // Connected machines keep their way in while the setting is off; without any, nothing listens.
    yield* watch((now) => now.enabled || now.peers.size > 0).pipe(
      Stream.runForEach((needed) =>
        needed ? FiberHandle.run(listening, listen) : FiberHandle.clear(listening),
      ),
      Effect.forkScoped,
    );
    const discovering = yield* FiberHandle.make();
    yield* watch((now) => (now.enabled ? now.port : null)).pipe(
      Stream.runForEach((port) =>
        port === null
          ? FiberHandle.clear(discovering)
          : FiberHandle.run(
              discovering,
              beacon.announce(port).pipe(Effect.andThen(followSightings), Effect.scoped),
            ),
      ),
      Effect.forkScoped,
    );
    yield* links.checkAll.pipe(
      Effect.andThen(asks.introduceMissed),
      Effect.repeat(Schedule.spaced(CHECK_INTERVAL)),
      Effect.forkScoped,
    );
  });

  yield* forkParked(
    start.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Connecting over the local network could not start", { cause }),
      ),
    ),
  );

  const finish: LanNetwork["Service"]["finish"] = Effect.fnUntraced(function* (input, scopes) {
    const known = SubscriptionRef.getUnsafe(state).asks;
    const missing = input.askIds
      .flatMap((id) => {
        const offered = known.get(id)?.offered ?? null;
        return offered === null ? [] : mcpClientScopes(offered);
      })
      .find((scope) => scopes?.includes(scope) === false);
    if (missing !== undefined) return yield* rpcAuthorizationError(missing);
    yield* asks.finish(input);
  });

  const forget = Effect.fn("LanNetwork.forget")(function* ({ environmentId }: LanForgetInput) {
    if (!SubscriptionRef.getUnsafe(state).peers.has(environmentId)) {
      return yield* new LanError({ reason: "not_found" });
    }
    yield* links.drop(environmentId, { why: "person", tell: links.targetOf(environmentId) }).pipe(
      links.toTheEnd,
      Effect.mapError((cause) => new LanError({ reason: "storage", cause })),
    );
  });

  return LanNetwork.of({
    changes: Stream.unwrap(
      // Someone is looking, so everyone is asked to speak up now.
      Effect.suspend(() =>
        SubscriptionRef.getUnsafe(state).enabled ? beacon.search : Effect.void,
      ).pipe(
        links.inBackground,
        Effect.as(
          SubscriptionRef.changes(state).pipe(
            Stream.buffer({ capacity: 1, strategy: "sliding" }),
            // Clients take the first one as complete, and drop computers that are not in it.
            Stream.filter(({ loaded }) => loaded),
            Stream.map((now) => snapshotOf(now, self)),
            Stream.changes,
          ),
        ),
      ),
    ),
    ask: asks.ask,
    finish,
    cancel: asks.cancel,
    answer: requests.answer,
    unblock: requests.unblock,
    forget,
  });
});

export const layer = Layer.effect(LanNetwork, make);
