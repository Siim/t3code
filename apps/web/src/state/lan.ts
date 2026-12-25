import { useAtomValue } from "@effect/atom-react";
import {
  ConnectionOnboarding,
  connectionRouteId,
  EnvironmentRegistry,
} from "@t3tools/client-runtime/connection";
import { offersLanConnect, pickLanEnvironment } from "@t3tools/client-runtime/lan-network";
import { hasIssueCommentDrafts } from "@t3tools/client-runtime/state/issues";
import { createLanEnvironmentAtoms } from "@t3tools/client-runtime/state/lan";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthAccessReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LanSnapshot } from "@t3tools/contracts/lan";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { parseUrl } from "@t3tools/shared/url";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { hasUnsentComposerDrafts } from "../composerDraftStore";
import { connectionAtomRuntime } from "../connection/runtime";
import {
  readLocalStorageValue,
  useLocalStorage,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  type AdoptedLanPeer,
  AdoptedLanPeers,
  isAdoptedLanAddress,
  lanRouteAt,
} from "./lanPeers.logic";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentPresentations, environmentSummaries } from "./presentation";
import { localEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentSession, sessionHasScope } from "./session";

export const lanEnvironment = createLanEnvironmentAtoms(connectionAtomRuntime, peerLinkEnvironment);

/**
 * The local network as `environmentId` sees it. Null until it answers, and for an environment
 * that does not offer this or does not let this client read who has access.
 */
export const lanSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): LanSnapshot | null => {
    const config = get(environmentPresentations.serverConfigsAtom).get(environmentId);
    if (!offersLanConnect(config)) return null;
    const session = get(environmentSession.sessionStateAtom(environmentId));
    if (!sessionHasScope(session, AuthAccessReadScope)) return null;
    const snapshot = get(lanEnvironment.snapshot({ environmentId, input: {} }));
    return AsyncResult.getOrElse(snapshot, () => null);
  }).pipe(Atom.withLabel(`web-lan-snapshot:${environmentId}`)),
);

const NO_LAN_SNAPSHOT_ATOM = Atom.make<LanSnapshot | null>(null);

export function useLanSnapshot(environmentId: EnvironmentId | null): LanSnapshot | null {
  return useAtomValue(
    environmentId === null ? NO_LAN_SNAPSHOT_ATOM : lanSnapshotAtom(environmentId),
  );
}

/** The snapshot while its environment is connected; null when it may be out of date. */
export const liveLanSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    get(environmentSummaries.connectedEnvironmentIdsAtom).includes(environmentId)
      ? get(lanSnapshotAtom(environmentId))
      : null,
  ).pipe(Atom.withLabel(`web-lan-live-snapshot:${environmentId}`)),
);

const followLinksAtom = Atom.family((environmentId: EnvironmentId) =>
  lanEnvironment.followLinks(environmentId, lanSnapshotAtom(environmentId)),
);

/** While mounted, keeps the links of connected environments in step with their computers. */
export const followLanLinksAtom = Atom.make((get): void => {
  for (const environmentId of get(environmentSummaries.connectedEnvironmentIdsAtom)) {
    get.mount(followLinksAtom(environmentId));
  }
}).pipe(Atom.withLabel("web-lan-follow-links"));

const ADOPTED_LAN_PEERS_KEY = "t3code:lan-adopted-peers";
const NO_ADOPTED_LAN_PEERS: AdoptedLanPeers = {};

export const readAdoptedLanPeers = (): AdoptedLanPeers =>
  readLocalStorageValue(ADOPTED_LAN_PEERS_KEY, NO_ADOPTED_LAN_PEERS, AdoptedLanPeers);

export const useAdoptedLanPeers = (): AdoptedLanPeers =>
  useLocalStorage(ADOPTED_LAN_PEERS_KEY, NO_ADOPTED_LAN_PEERS, AdoptedLanPeers)[0];

export const updateAdoptedLanPeers = (
  update: (current: AdoptedLanPeers) => AdoptedLanPeers,
): void =>
  // Kept for this session even when the browser refuses, or a computer would be added repeatedly.
  writeLocalStorageValue(ADOPTED_LAN_PEERS_KEY, update, NO_ADOPTED_LAN_PEERS, AdoptedLanPeers, {
    keepRejected: true,
  });

/** Records what this app did about `peerId` as `environmentId` reports it; null forgets it. */
export const rememberLanPeer = (
  environmentId: EnvironmentId,
  peerId: EnvironmentId,
  known: AdoptedLanPeer | null,
): void =>
  updateAdoptedLanPeers((adopted) => {
    const { [peerId]: _previous, ...others } = adopted[environmentId] ?? {};
    return {
      ...adopted,
      [environmentId]: known === null ? others : { ...others, [peerId]: known },
    };
  });

/** Whether removing the environment from this app would delete something the person wrote. */
export const hasUnsentDrafts = (environmentId: EnvironmentId): boolean =>
  hasUnsentComposerDrafts(environmentId) || hasIssueCommentDrafts(appAtomRegistry, environmentId);

/** Gives a saved environment another address, keeping the credential it is signed in with. */
export const updateSavedAddress = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:lan:update-saved-address",
  execute: (input: ConnectionOnboarding.BearerConnectionUpdateInput) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.updateBearer(input)),
    ),
});

/**
 * Drops the LAN route at `url`, if it is still saved. Routes the person has stay. Without any, the
 * environment is removed, or kept as it is while it holds unsent drafts: every saved environment
 * needs a route. The registry decides all of it under one lock. Says what became of the
 * environment.
 */
export const removeLanRoute = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:lan:remove-route",
  execute: Effect.fnUntraced(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly url: string;
  }) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const saved = SubscriptionRef.get(registry.entries).pipe(
      Effect.map((entries) => entries.get(input.environmentId)),
    );
    const entry = yield* saved;
    const route = entry === undefined ? undefined : lanRouteAt(entry, input.url);
    if (route === undefined) return "unaffected" as const;
    yield* registry.removeRoute(input.environmentId, connectionRouteId(route.target), {
      keepEnvironment: () => hasUnsentDrafts(input.environmentId),
    });
    const left = yield* saved;
    if (left === undefined) return "removed" as const;
    return lanRouteAt(left, input.url) === undefined ? ("unaffected" as const) : ("kept" as const);
  }),
});

/**
 * The environment on the computer this app runs on, while the app reaches it over loopback. Only
 * from there do the loopback addresses it gives for connected computers lead anywhere.
 */
export const sameComputerEnvironmentIdAtom = Atom.make((get): EnvironmentId | null => {
  const loopbackConnection = (environmentId: EnvironmentId) => {
    const prepared = Option.getOrNull(
      get(environmentSession.preparedConnectionValueAtom(environmentId)),
    );
    const host = prepared === null ? undefined : parseUrl(prepared.httpBaseUrl)?.hostname;
    return host !== undefined && isLocalLoopbackHost(host) ? prepared : null;
  };
  const local = get(localEnvironmentIdAtom);
  if (local !== null) return loopbackConnection(local) === null ? null : local;
  const adopted = readAdoptedLanPeers();
  for (const environmentId of get(environmentSummaries.connectedEnvironmentIdsAtom)) {
    const connection = loopbackConnection(environmentId);
    // An SSH tunnel ends on loopback too, and so does a computer connected over the LAN. Only the
    // connection in use tells: a computer can be saved over several routes.
    if (connection?.target._tag !== "BearerConnectionTarget") continue;
    if (isAdoptedLanAddress(adopted, environmentId, connection.httpBaseUrl)) continue;
    return environmentId;
  }
  return null;
}).pipe(Atom.withLabel("web-same-computer-environment-id"));

/**
 * The environment "Connect your network" acts for when nobody names one, by the environment on
 * screen. Null when this client may ask from none.
 */
export const connectNetworkEnvironmentIdAtom = Atom.family((onScreen: EnvironmentId | null) =>
  Atom.make((get): EnvironmentId | null =>
    pickLanEnvironment({
      thisComputer: get(sameComputerEnvironmentIdAtom) ?? get(localEnvironmentIdAtom),
      onScreen,
      environments: get(environmentPresentations.presentationsAtom),
      mayAsk: (environmentId) => get(lanEnvironment.ask.permissionAtom(environmentId)),
    }),
  ).pipe(Atom.withLabel(`web-connect-network-environment-id:${onScreen}`)),
);

/** Whether to say which computer something is about: it is not this one, or not the only one. */
export const namesLanComputerAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make(
    (get) =>
      environmentId !== null &&
      (get(sameComputerEnvironmentIdAtom) !== environmentId ||
        get(environmentSummaries.connectedEnvironmentIdsAtom).length > 1),
  ).pipe(Atom.withLabel(`web-lan-names-computer:${environmentId}`)),
);

export interface ConnectNetworkRequest {
  readonly id: number;
  readonly environmentId: EnvironmentId;
}

export const connectNetworkRequestAtom = Atom.make<ConnectNetworkRequest | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-connect-network-request"),
);

let lastRequestId = 0;

/** Opens the "Connect your network" dialog for the computer that will ask. */
export function openConnectNetwork(environmentId: EnvironmentId): void {
  appAtomRegistry.set(connectNetworkRequestAtom, { id: ++lastRequestId, environmentId });
}

export function closeConnectNetwork(request: ConnectNetworkRequest): void {
  if (appAtomRegistry.get(connectNetworkRequestAtom) === request) {
    appAtomRegistry.set(connectNetworkRequestAtom, null);
  }
}
