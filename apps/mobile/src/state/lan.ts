import { offersLanConnect, pickLanEnvironment } from "@t3tools/client-runtime/lan-network";
import { createLanEnvironmentAtoms } from "@t3tools/client-runtime/state/lan";
import { AuthAccessReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LanSnapshot } from "@t3tools/contracts/lan";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { peerLinkEnvironment } from "./peerLinks";
import { connectedEnvironmentIdsAtom, environmentPresentations } from "./presentation";
import { environmentSession, sessionHasScope } from "./session";

export const lanEnvironment = createLanEnvironmentAtoms(connectionAtomRuntime, peerLinkEnvironment);

/**
 * The local network as `environmentId` sees it. Null until it answers, and for an environment
 * that does not offer this or does not let this device read who has access.
 */
export const lanSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): LanSnapshot | null => {
    const config = get(environmentPresentations.presentationAtom(environmentId))?.serverConfig;
    if (!offersLanConnect(config)) return null;
    const session = get(environmentSession.sessionStateAtom(environmentId));
    if (!sessionHasScope(session, AuthAccessReadScope)) return null;
    const snapshot = get(lanEnvironment.snapshot({ environmentId, input: {} }));
    return AsyncResult.getOrElse(snapshot, () => null);
  }).pipe(Atom.withLabel(`mobile-lan:snapshot:${environmentId}`)),
);

const followLinksAtom = Atom.family((environmentId: EnvironmentId) =>
  lanEnvironment.followLinks(environmentId, lanSnapshotAtom(environmentId)),
);

/** While mounted, keeps the links of connected environments in step with their computers. */
export const followLanLinksAtom = Atom.make((get): void => {
  for (const environmentId of get(connectedEnvironmentIdsAtom)) {
    get.mount(followLinksAtom(environmentId));
  }
}).pipe(Atom.withLabel("mobile-lan:follow-links"));

interface LanRequestRow {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly snapshot: LanSnapshot;
}

const NO_REQUEST_ROWS: ReadonlyArray<LanRequestRow> = [];

/** Connected environments that hold requests this device may answer. */
export const lanRequestRowsAtom = Atom.make((get) => {
  const rows = [...get(environmentPresentations.presentationsAtom)].flatMap(
    ([environmentId, presentation]): ReadonlyArray<LanRequestRow> => {
      if (
        presentation.connection.phase !== "connected" ||
        !get(lanEnvironment.answer.permissionAtom(environmentId))
      ) {
        return [];
      }
      const snapshot = get(lanSnapshotAtom(environmentId));
      return snapshot === null || snapshot.requests.length === 0
        ? []
        : [{ environmentId, environmentLabel: presentation.entry.target.label, snapshot }];
    },
  );
  return rows.length === 0 ? NO_REQUEST_ROWS : rows;
}).pipe(Atom.withLabel("mobile-lan:request-rows"));

/** Requests answered or closed on this device, which it does not open again by itself. */
export const closedLanRequestsAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile-lan:closed-requests"),
);

export function closeLanRequest(key: string): void {
  appAtomRegistry.update(closedLanRequestsAtom, (closed) => new Set(closed).add(key));
}

/** Opens a request again that was closed here without an answer. */
export function reviewLanRequest(key: string): void {
  appAtomRegistry.update(closedLanRequestsAtom, (closed) => {
    const next = new Set(closed);
    next.delete(key);
    return next;
  });
}

/** Where "Connect your network" works, given the environment on screen; null when nowhere. */
export const connectNetworkEnvironmentIdAtom = Atom.family((onScreen: EnvironmentId | null) =>
  Atom.make((get) =>
    pickLanEnvironment({
      onScreen,
      environments: get(environmentPresentations.presentationsAtom),
      mayAsk: (environmentId) => get(lanEnvironment.ask.permissionAtom(environmentId)),
    }),
  ).pipe(Atom.withLabel(`mobile-lan:connect-network-environment:${onScreen}`)),
);

export interface ConnectNetworkRequest {
  readonly id: number;
  readonly environmentId: EnvironmentId;
  /** Whether its sheet came up. iOS drops one that opens while another is closing. */
  readonly shown: boolean;
}

/** The "Connect network" sheet that was asked for last, until it closes. */
export const connectNetworkRequestAtom = Atom.make<ConnectNetworkRequest | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile-lan:connect-network-request"),
);

let lastRequestId = 0;

/** Opens the "Connect network" sheet over whatever is on screen. */
export function openConnectNetwork(environmentId: EnvironmentId): void {
  const current = appAtomRegistry.get(connectNetworkRequestAtom);
  if (current?.shown && current.environmentId === environmentId) return;
  appAtomRegistry.set(connectNetworkRequestAtom, {
    id: ++lastRequestId,
    environmentId,
    shown: false,
  });
}

const updateRequest = (
  id: number,
  next: (request: ConnectNetworkRequest) => ConnectNetworkRequest | null,
) =>
  appAtomRegistry.update(connectNetworkRequestAtom, (current) =>
    current?.id === id ? next(current) : current,
  );

export const markConnectNetworkShown = (id: number): void =>
  updateRequest(id, (request) => ({ ...request, shown: true }));

export const closeConnectNetwork = (id: number): void => updateRequest(id, () => null);
