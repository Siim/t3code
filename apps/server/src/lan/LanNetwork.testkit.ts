// oxlint-disable effecttsgo/node-builtin-import -- Hands the listeners the node:http requests they serve.
import * as NodeStream from "node:stream";
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import type { LanAsk, LanSnapshot } from "@t3tools/contracts/lan";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { type PeerLink, PeerLinkError } from "@t3tools/contracts/peerLink";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as McpOAuthHttp from "../auth/mcpOAuthHttp.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerHttp from "../http.ts";
import * as PeerHttp from "../peer/http.ts";
import * as PeerClientPairing from "../peer/PeerClientPairing.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LanBeacon from "./LanBeacon.ts";
import * as LanChannel from "./LanChannel.ts";
import * as LanIdentity from "./LanIdentity.ts";
import * as LanNetwork from "./LanNetwork.ts";
import { CallStranger, LanStrangerError, type StrangerCall } from "./LanNetworkHttp.ts";
import * as LanPeers from "./LanPeers.ts";
import * as LanPeerSessions from "./LanPeerSessions.ts";
import { LAN_PORT } from "./LanProtocol.ts";

type Handlers = LanChannel.LanChannelHandlers;

interface HttpAnswer {
  readonly status: number;
  readonly body: unknown;
}

const jsonBytes = (value: unknown) => Buffer.from(JSON.stringify(value));

/** One request to a listener, as node:http would hand it over, coming from `address`. */
export const deliver = (
  listener: NodeHttp.RequestListener,
  request: {
    readonly address: string;
    readonly path: string;
    readonly body?: unknown;
    readonly headers?: Readonly<Record<string, string | undefined>>;
  },
) =>
  Effect.callback<HttpAnswer>((resume) => {
    const text = request.body === undefined ? [] : [jsonBytes(request.body)];
    const incoming = Object.assign(NodeStream.Readable.from(text), {
      method: request.body === undefined ? "GET" : "POST",
      url: request.path,
      headers: {
        host: `10.0.0.1:${LAN_PORT}`,
        "content-type": "application/json",
        ...request.headers,
      },
      socket: { remoteAddress: `::ffff:${request.address}`, destroyed: false },
    });
    let status = 0;
    const response = {
      destroyed: false,
      once: () => undefined,
      writeHead: (code: number) => (status = code),
      end: (answer: string, sent: () => void) => {
        sent();
        resume(Effect.succeed({ status, body: JSON.parse(answer) as unknown }));
      },
    };
    listener(
      incoming as unknown as NodeHttp.IncomingMessage,
      response as unknown as NodeHttp.ServerResponse<NodeHttp.IncomingMessage>,
    );
  });

const sameKey = (a: Uint8Array | null, b: Uint8Array) =>
  a !== null && Buffer.from(a).equals(Buffer.from(b));

/** The local network, in memory: who listens where, who announces, and what a stranger is told. */
export const makeNetwork = Effect.gen(function* () {
  const servers = new Map<string, Handlers>();
  const announced = yield* SubscriptionRef.make<ReadonlyMap<string, LanBeacon.LanSighting>>(
    new Map(),
  );
  return {
    servers,
    announced,
    /** Stands in between: answers a call itself, or lets it through with `forward`. */
    tamper: undefined as
      | ((
          call: StrangerCall,
          forward: (call: StrangerCall) => Effect.Effect<unknown, LanStrangerError>,
        ) => Effect.Effect<unknown, LanStrangerError>)
      | undefined,
    /** Spends a link code at the machine that issued it. */
    redeemers: new Map<
      string,
      (code: string, by: EnvironmentId) => AuthMcpClientAccess | undefined
    >(),
  };
});
export type Network = Effect.Success<typeof makeNetwork>;

/** Beacons over `network`, where every announcement reaches everyone at once. */
const layerBeacon = (network: Network, name: string, address: string) =>
  Layer.succeed(LanBeacon.LanBeacon, {
    id: `${name}-start`,
    announce: (port) =>
      Effect.acquireRelease(
        SubscriptionRef.update(network.announced, (now) =>
          new Map(now).set(name, { id: `${name}-start`, address, port }),
        ),
        () =>
          SubscriptionRef.update(
            network.announced,
            (now) => new Map([...now].filter(([other]) => other !== name)),
          ),
      ),
    sightings: SubscriptionRef.changes(network.announced).pipe(
      Stream.map((now) => [...now].flatMap(([other, seen]) => (other === name ? [] : [seen]))),
    ),
    search: Effect.void,
    available: Stream.succeed(true),
  });

/** Tells when links change, which the network's own state does not show. */
const watchLinks = Effect.gen(function* () {
  const linked = yield* SubscriptionRef.make<ReadonlySet<string>>(new Set());
  const until = (matches: (now: ReadonlySet<string>) => boolean) =>
    SubscriptionRef.changes(linked).pipe(Stream.filter(matches), Stream.runHead, Effect.asVoid);
  return {
    around: (links: PeerLinks.PeerLinks["Service"]): PeerLinks.PeerLinks["Service"] => ({
      ...links,
      linkConfirmed: (input) =>
        links
          .linkConfirmed(input)
          .pipe(
            Effect.tap(() =>
              SubscriptionRef.update(linked, (now) => new Set([...now, input.environmentId])),
            ),
          ),
      recordExpiry: (id, expiresAt) =>
        links
          .recordExpiry(id, expiresAt)
          .pipe(
            Effect.tap(() =>
              SubscriptionRef.update(linked, (now) => new Set([...now, `renewed ${id}`])),
            ),
          ),
      unlink: (id) =>
        links
          .unlink(id)
          .pipe(
            Effect.tap(() =>
              SubscriptionRef.update(
                linked,
                (now) => new Set([...now].filter((other) => other !== id)),
              ),
            ),
          ),
    }),
    linkedTo: (...others: ReadonlyArray<string>) =>
      until((now) => others.every((id) => now.has(id))),
    renewedWith: (other: string) => until((now) => now.has(`renewed ${other}`)),
    unlinkedFrom: (other: string) => until((now) => !now.has(other)),
  };
});

const observe = (lan: LanNetwork.LanNetwork["Service"]) => {
  /** The first state, now or later, that `matches`. */
  const when = (matches: (snapshot: LanSnapshot) => boolean) =>
    lan.changes.pipe(
      Stream.filter(matches),
      Stream.runHead,
      Effect.map((found) => Option.getOrThrow(found)),
    );
  const askFor = (snapshot: LanSnapshot, other: string) =>
    snapshot.asks.find((ask) => ask.environmentId === other);
  return {
    lan,
    when,
    now: when(() => true),
    /** Waits until the ask to `other` has one of `statuses`, and answers it. */
    asked: (other: string, ...statuses: ReadonlyArray<LanAsk["status"]>) =>
      when((snapshot) => {
        const status = askFor(snapshot, other)?.status;
        return status !== undefined && statuses.includes(status);
      }).pipe(Effect.map((snapshot) => askFor(snapshot, other)!)),
    connectedTo: (...others: ReadonlyArray<string>) =>
      when(({ peers }) => others.every((id) => peers.some((peer) => peer.environmentId === id))),
  };
};

const descriptorOf = (environmentId: EnvironmentId): ExecutionEnvironmentDescriptor => ({
  environmentId,
  label: `Machine ${environmentId}`,
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
    mcpModeLimitHeader: true,
    linkFence: true,
    linkClientPairing: true,
  },
});

/** What survives a restart of one machine. */
export const makeDisk = () => ({
  secrets: new Map<string, Uint8Array>(),
  peers: new Map<EnvironmentId, LanPeers.LanPeerRecord>(),
  /** By key. */
  refusals: new Map<string, LanPeers.LanRefusalRecord>(),
  links: new Map<EnvironmentId, PeerLink>(),
});

export interface MachineOptions {
  readonly address: string;
  readonly disk?: ReturnType<typeof makeDisk>;
  readonly enabled?: boolean;
  readonly policy?: ManagedPolicySummary;
  readonly env?: NodeJS.ProcessEnv;
  readonly devUrl?: URL;
  readonly kernelRelease?: string;
  /** Files that exist there, besides the CPU information of a physical computer. */
  readonly files?: Readonly<Record<string, string>>;
  /** The loopback ports something else holds. */
  readonly takenPorts?: ReadonlyArray<number>;
}

/** One machine on `network`, named by its environment ID, with everything but `LanNetwork` faked. */
export const startMachine = Effect.fn("startMachine")(function* (
  network: Network,
  name: string,
  options: MachineOptions,
) {
  const environmentId = EnvironmentId.make(name);
  const { address } = options;
  const at = `${address}:${LAN_PORT}`;
  const disk = options.disk ?? makeDisk();
  const forwards = new Map<number, Parameters<LanChannel.LanChannel["Service"]["forward"]>[0]>();
  const taken = new Set(options.takenPorts);
  const codes = new Map<string, { for: EnvironmentId; access: AuthMcpClientAccess }>();
  /** What each machine may do here through a session it signed in to. */
  const sessions = new Map<EnvironmentId, AuthMcpClientAccess>();
  /** The access of every link code this machine ever made. */
  const minted: Array<AuthMcpClientAccess> = [];
  const disconnected: Array<EnvironmentId> = [];
  const failing = { links: false };
  const files: Readonly<Record<string, string | undefined>> = {
    "/proc/cpuinfo": "flags\t\t: fpu sse2\n",
    ...options.files,
  };

  const channel = LanChannel.LanChannel.of({
    listen: (handlers) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          network.servers.set(at, handlers);
          return { port: LAN_PORT };
        }),
        () => Effect.sync(() => network.servers.delete(at)),
      ),
    forward: (input) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          let port = input.preferredPort ?? 50_000;
          while (taken.has(port) || forwards.has(port)) port += 1;
          forwards.set(port, input);
          return { port };
        }),
        ({ port }) => Effect.sync(() => forwards.delete(port)),
      ),
    call: Effect.fnUntraced(function* (input) {
      let reason: "unreachable" | "identity" = "unreachable";
      for (const target of input.addresses) {
        const server = network.servers.get(`${target.address}:${target.port}`);
        if (server === undefined) continue;
        if (!sameKey(server.keyOf(input.from, "control"), input.key)) {
          reason = "identity";
          continue;
        }
        const answer = yield* deliver(server.control(input.from, input.key), {
          address,
          path: input.path,
          body: input.body,
        });
        if (answer.status === 200) return answer.body;
        return yield* new LanChannel.LanChannelError({ reason: "refused" });
      }
      return yield* new LanChannel.LanChannelError({ reason });
    }),
    disconnect: (from) => Effect.sync(() => void disconnected.push(from)),
  });

  /** Whether a connection through the forward on `port` reaches the other machine's own server. */
  const reaches = (port: number) => {
    const forward = forwards.get(port);
    return (
      forward !== undefined &&
      forward.addresses().some((target) => {
        const server = network.servers.get(`${target.address}:${target.port}`);
        return sameKey(server?.keyOf(forward.from, "data") ?? null, forward.key);
      })
    );
  };

  const refuseLink = (reason: PeerLinkError["reason"]) =>
    new PeerLinkError({ reason, message: `${name}: ${reason}` });
  const linkOf = (id: EnvironmentId) =>
    Effect.fromNullishOr(disk.links.get(id)).pipe(
      Effect.mapError(() => refuseLink("unknown_link")),
    );
  /** Links in memory, where the only address that ever answers is a forward into the channel. */
  const { around, ...linking } = yield* watchLinks;
  const peerLinks = around({
    link: () => refuseLink("unreachable"),
    linkUnlessLinked: () => refuseLink("unreachable"),
    linkConfirmed: Effect.fnUntraced(function* (input) {
      const port = Number(new URL(input.url).port);
      if (failing.links) return yield* refuseLink("pairing_rejected");
      if (!reaches(port)) return yield* refuseLink("unreachable");
      const redeem = network.redeemers.get(input.environmentId);
      if (redeem?.(input.pairingCode, environmentId) !== input.access) {
        return yield* refuseLink("pairing_rejected");
      }
      const now = yield* DateTime.now;
      const link: PeerLink = {
        environmentId: input.environmentId,
        label: input.environmentId,
        urls: [input.url],
        access: input.access,
        linkedAt: now,
        expiresAt: DateTime.add(now, { days: 30 }),
        lastReachedAt: now,
        lastError: null,
      };
      disk.links.set(input.environmentId, link);
      return link;
    }),
    moveAddress: ({ environmentId: id, from, to }) =>
      Effect.sync(() => {
        const link = disk.links.get(id);
        if (link === undefined) return;
        disk.links.set(id, { ...link, urls: link.urls.map((url) => (url === from ? to : url)) });
      }),
    list: Effect.sync(() =>
      [...disk.links.values()].map((link) => ({ ...link, status: "reachable" as const })),
    ),
    names: Effect.sync(() =>
      [...disk.links.values()].map(({ environmentId: id, label }) => ({
        environmentId: id,
        label,
      })),
    ),
    get: (id) => Effect.sync(() => Option.fromNullishOr(disk.links.get(id))),
    unlink: (id) => Effect.sync(() => ({ removed: disk.links.delete(id), endedThere: false })),
    resolve: (id) =>
      linkOf(id).pipe(
        Effect.map((link) => ({
          link,
          url: link.urls[0]!,
          token: "token",
          capabilities: { repositoryIdentity: true },
        })),
      ),
    recordOutcome: (id, { error: lastError }) =>
      Effect.sync(() => {
        const link = disk.links.get(id);
        if (link !== undefined) disk.links.set(id, { ...link, lastError });
      }),
    recordExpiry: (id, expiresAt) =>
      Effect.sync(() => {
        const link = disk.links.get(id);
        if (link !== undefined) disk.links.set(id, { ...link, expiresAt });
      }),
  });

  const secretStore = ServerSecretStore.ServerSecretStore.of({
    get: (key) => Effect.sync(() => Option.fromNullishOr(disk.secrets.get(key))),
    set: (key, value) => Effect.sync(() => void disk.secrets.set(key, value)),
    create: (key, value) => Effect.sync(() => void disk.secrets.set(key, value)),
    getOrCreateRandom: (key, bytes) =>
      Effect.sync(() => {
        const value =
          disk.secrets.get(key) ?? globalThis.crypto.getRandomValues(new Uint8Array(bytes));
        disk.secrets.set(key, value);
        return value;
      }),
    remove: (key) => Effect.sync(() => void disk.secrets.delete(key)),
  });

  const layerFakes = Layer.mergeAll(
    Layer.succeed(LanChannel.LanChannel, channel),
    layerBeacon(network, name, address),
    Layer.succeed(
      LanPeers.LanPeers,
      LanPeers.LanPeers.of({
        list: Effect.sync(() => [...disk.peers.values()]),
        save: (peer) => Effect.sync(() => void disk.peers.set(peer.environmentId, peer)),
        update: (id, patch) =>
          Effect.sync(() => {
            const peer = disk.peers.get(id);
            if (peer !== undefined) disk.peers.set(id, { ...peer, ...patch });
          }),
        remove: (id) => Effect.sync(() => void disk.peers.delete(id)),
        refusals: Effect.sync(() => [...disk.refusals.values()]),
        refuse: (record) => Effect.sync(() => void disk.refusals.set(record.publicKey, record)),
        pardon: (publicKey) => Effect.sync(() => void disk.refusals.delete(publicKey)),
      }),
    ),
    Layer.succeed(
      LanPeerSessions.LanPeerSessions,
      LanPeerSessions.LanPeerSessions.of({
        mintLinkCode: ({ environmentId: id, access }) =>
          Effect.sync(() => {
            const code = `${name}-code-${minted.length + 1}`;
            codes.set(code, { for: id, access });
            minted.push(access);
            return code;
          }),
        mintThrough: (_callerSessionId, mint) => mint,
        revoke: (id) =>
          Effect.sync(() => {
            sessions.delete(id);
            for (const [code, issued] of codes) if (issued.for === id) codes.delete(code);
          }),
      }),
    ),
    Layer.succeed(PeerLinks.PeerLinks, peerLinks),
    // Any call renews the link it goes through, as on a real one.
    Layer.succeed(PeerMcpClient.PeerMcpClient, {
      call: ({ environmentId: id }) =>
        DateTime.now.pipe(
          Effect.flatMap((now) => peerLinks.recordExpiry(id, DateTime.add(now, { days: 30 }))),
          Effect.andThen(
            new OrchestratorMcpFailure({ code: "capability_denied", message: "Not in tests." }),
          ),
        ),
    }),
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(environmentId),
      getDescriptor: Effect.succeed(descriptorOf(environmentId)),
    }),
    LanIdentity.layer.pipe(
      Layer.provide(Layer.succeed(ServerSecretStore.ServerSecretStore, secretStore)),
    ),
    Layer.effect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, devUrl: options.devUrl })),
    ).pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-lan-network-" })),
      Layer.provide(NodeServices.layer),
    ),
    ServerSettings.layerTest({ enableLanDiscovery: options.enabled ?? true }, options.policy),
    Layer.succeed(HostProcess.Environment, options.env ?? {}),
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.KernelRelease, options.kernelRelease ?? "6.8.0-45-generic"),
    FileSystem.layerNoop({
      exists: (path) => Effect.succeed(files[path] !== undefined),
      readFileString: (path) => Effect.succeed(files[path] ?? ""),
    }),
    Layer.succeed(CallStranger, (call: StrangerCall) => {
      const forward = Effect.fnUntraced(function* (sent: StrangerCall) {
        const server = network.servers.get(`${sent.target.address}:${sent.target.port}`);
        if (server === undefined) return yield* new LanStrangerError({ reason: "unreachable" });
        const answer = yield* deliver(server.ask, { address, path: sent.path, body: sent.body });
        if (answer.status === 200) return answer.body;
        return yield* new LanStrangerError({
          reason:
            answer.status === 429 ? "busy" : answer.status === 403 ? "refused" : "incompatible",
        });
      });
      // Asked for every attempt, as a retry runs the same effect again.
      return Effect.suspend(() => network.tamper?.(call, forward) ?? forward(call));
    }),
  );
  const context = yield* LanNetwork.layer.pipe(
    Layer.provideMerge(layerFakes),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.fresh,
    Layer.build,
  );
  const lan = Context.get(context, LanNetwork.LanNetwork);
  const settings = Context.get(context, ServerSettings.ServerSettingsService);
  const identity = Context.get(context, LanIdentity.LanIdentity);

  network.redeemers.set(name, (code, by) => {
    const issued = codes.get(code);
    codes.delete(code);
    if (issued?.for !== by) return undefined;
    sessions.set(by, issued.access);
    return issued.access;
  });
  return {
    environmentId,
    address,
    ...observe(lan),
    ...linking,
    settings,
    identity,
    disk,
    sessions,
    minted,
    disconnected,
    failing,
    forwards,
    /** Whether this machine can open a connection to `other`'s own server. */
    reachesServerOf: (other: string) => {
      const port = disk.peers.get(EnvironmentId.make(other))?.forwardPort;
      return port !== null && port !== undefined && reaches(port);
    },
    /** What `other` answers this machine's `key` on the control channel, or why it does not. */
    controls: (other: { readonly address: string }, path: string, body: unknown, key: Uint8Array) =>
      channel
        .call({
          from: environmentId,
          to: environmentId,
          key,
          addresses: [{ address: other.address, port: LAN_PORT }],
          path,
          body,
        })
        .pipe(Effect.catch(({ reason }) => Effect.succeed(reason))),
  };
});
export interface Machine extends Effect.Success<ReturnType<typeof startMachine>> {}

class MachineApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.mcpOAuth)
  .add(EnvironmentHttpApi.groups.peerLink) {}

/**
 * A machine made of the real modules on this machine's loopback: its own server, database, keys
 * and links, behind the real encrypted channel. Only its beacons go over `network`.
 */
export const startRealMachine = Effect.fn("startRealMachine")(function* (
  network: Network,
  name: string,
) {
  const environmentId = EnvironmentId.make(name);
  const server = NodeHttp.createServer();
  const base = yield* EnvironmentAuth.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(ManagedPolicy.layerTest(), ServerSettings.layerTest())),
    Layer.provideMerge(Layer.mergeAll(Sqlite.layerMemory, ServerSecretStore.layer)),
    Layer.provideMerge(ServerEnvironment.layerIdentity),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-lan-machine-" })),
    Layer.provideMerge(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(environmentId),
        getDescriptor: Effect.succeed(descriptorOf(environmentId)),
      }),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
    Layer.build,
  );
  yield* HttpRouter.serve(
    HttpApiBuilder.layer(MachineApi).pipe(
      Layer.provide(
        McpOAuthHttp.layerWithLinkState(() => Effect.succeed({ linked: false })).pipe(
          Layer.provide(McpOAuth.layer),
        ),
      ),
      Layer.provide(PeerHttp.layer.pipe(Layer.provide(PeerClientPairing.layerIssuer))),
      Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(
    Layer.provide(NodeHttpServer.layer(() => server, { host: "127.0.0.1", port: 0 })),
    Layer.provide(Layer.succeedContext(base)),
    Layer.fresh,
    Layer.build,
  );
  const { around, ...linking } = yield* watchLinks;
  const context = yield* Layer.merge(LanNetwork.layer, PeerClientPairing.layer).pipe(
    Layer.provide(PeerMcpClient.layer),
    // The tests themselves may run in a container.
    Layer.provide(Layer.succeed(HostProcess.Environment, { T3CODE_LAN_DISCOVERY: "1" })),
    Layer.provideMerge(
      Layer.mergeAll(
        layerBeacon(network, name, "127.0.0.1"),
        Layer.sync(LanChannel.LanChannel, () =>
          LanChannel.make(server, { host: "127.0.0.1", port: 0 }),
        ),
        LanIdentity.layer,
        LanPeers.layer,
        LanPeerSessions.layer,
        Layer.effect(
          PeerLinks.PeerLinks,
          Effect.map(PeerLinks.PeerLinks, (links) => around(links)),
        ).pipe(Layer.provide(PeerLinks.layer)),
      ),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeedContext(base)),
    Layer.fresh,
    Layer.build,
  );
  return {
    environmentId,
    ...observe(Context.get(context, LanNetwork.LanNetwork)),
    ...linking,
    links: Context.get(context, PeerLinks.PeerLinks),
    pairing: Context.get(context, PeerClientPairing.PeerClientPairing),
    channel: Context.get(context, LanChannel.LanChannel),
    identity: Context.get(context, LanIdentity.LanIdentity),
    auth: Context.get(base, EnvironmentAuth.EnvironmentAuth),
  };
});
