import {
  type ConnectionCatalogEntry,
  type ConnectionRoute,
  connectionRouteId,
  connectionRouteKind,
  connectionRoutes,
  routeHttpBaseUrl,
  routesAfterRemoving,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LanPeer, LanSnapshot } from "@t3tools/contracts/lan";
import { parseUrl } from "@t3tools/shared/url";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

const AdoptedLanPeer = Schema.Struct({
  /**
   * The latest connection between the two computers that this app added, or saw while it had the
   * other one saved. Connecting them anew makes another time.
   */
  connectedAt: Schema.Number,
  /** Whether this app added its LAN route for that connection. */
  added: Schema.Boolean,
  /** The loopback address of the LAN route this app added, for that connection or an earlier one. */
  url: Schema.NullOr(Schema.String),
  /** Disconnected, and still saved for its unsent drafts until the person removes it. */
  kept: Schema.optionalKey(Schema.Boolean),
});
export type AdoptedLanPeer = typeof AdoptedLanPeer.Type;

const AdoptedLanPeersOfOne = Schema.Record(Schema.String, AdoptedLanPeer);
type AdoptedLanPeersOfOne = typeof AdoptedLanPeersOfOne.Type;

/**
 * What this app did about connected computers, by the environment that reported them and then by
 * theirs. Another environment on this computer has its own connections and says nothing of these.
 */
export const AdoptedLanPeers = Schema.Record(Schema.String, AdoptedLanPeersOfOne);
export type AdoptedLanPeers = typeof AdoptedLanPeers.Type;

const originOf = (url: string | null): string | null =>
  url === null ? null : (parseUrl(url)?.origin ?? null);

const sameOrigin = (a: string | null, b: string | null): boolean =>
  originOf(a) !== null && originOf(a) === originOf(b);

/** Whether `url` leads to `environmentId` on another computer, through a LAN route added here. */
export const isAdoptedLanAddress = (
  adopted: AdoptedLanPeers,
  environmentId: EnvironmentId,
  url: string,
): boolean =>
  Object.values(adopted).some((peers) => sameOrigin(peers[environmentId]?.url ?? null, url));

/** Whether a saved route is a LAN route added here, though its address is a loopback one. */
export function isLanRoute(
  adopted: AdoptedLanPeers,
  environmentId: EnvironmentId,
  route: ConnectionRoute,
): boolean {
  const url = routeHttpBaseUrl(route);
  return url !== null && isAdoptedLanAddress(adopted, environmentId, url);
}

/** The saved route to a loopback address of the local network, never one of the person's own. */
export const lanRouteAt = (
  entry: ConnectionCatalogEntry,
  url: string,
): ConnectionRoute | undefined =>
  connectionRoutes(entry).find(
    (route) =>
      route.target._tag === "BearerConnectionTarget" &&
      connectionRouteKind(route) === "loopback" &&
      sameOrigin(routeHttpBaseUrl(route), url),
  );

/**
 * `adopted` with the connections of saved computers noted, so removing one from the app keeps it
 * removed even when its LAN route was never added.
 */
export function noteLanPeers(input: {
  readonly peers: ReadonlyArray<LanPeer>;
  readonly saved: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly adopted: AdoptedLanPeersOfOne;
}): AdoptedLanPeersOfOne {
  const noted: Record<string, AdoptedLanPeer> = {};
  for (const { environmentId, connectedAt: time } of input.peers) {
    const known = input.adopted[environmentId];
    const connectedAt = DateTime.toEpochMillis(time);
    if (!input.saved.has(environmentId) || known?.connectedAt === connectedAt) continue;
    noted[environmentId] = { connectedAt, added: false, url: known?.url ?? null };
  }
  return Object.keys(noted).length === 0 ? input.adopted : { ...input.adopted, ...noted };
}

export type LanPeerStep =
  | { readonly type: "none" }
  /** Pair with it, which adds its LAN route, and then drop the one at `staleUrl`. */
  | { readonly type: "pair"; readonly peer: LanPeer; readonly staleUrl: string | null }
  /** Its loopback port changed: give the saved route the new address. */
  | { readonly type: "move"; readonly peer: LanPeer }
  /** Drop the LAN route at `url`. Without another way in, the environment goes too or is kept. */
  | { readonly type: "drop"; readonly url: string };

const NONE: LanPeerStep = { type: "none" };

/** What this app has to do so one saved environment follows its computer's LAN connection. */
export function nextLanPeerStep(input: {
  readonly environmentId: EnvironmentId;
  /**
   * Null unless it is loaded and the environment that reports it is connected. A loaded one names
   * every connected computer, also while discovery is off.
   */
  readonly snapshot: Pick<LanSnapshot, "peers"> | null;
  readonly entry: ConnectionCatalogEntry | undefined;
  readonly known: AdoptedLanPeer | undefined;
}): LanPeerStep {
  const { snapshot, entry, known } = input;
  if (snapshot === null) return NONE;
  const saved = known?.url && entry !== undefined ? lanRouteAt(entry, known.url) : undefined;
  const staleUrl = saved === undefined ? null : (known?.url ?? null);
  const peer = snapshot.peers.find(({ environmentId }) => environmentId === input.environmentId);
  if (peer === undefined) {
    return staleUrl === null || known?.kept === true ? NONE : { type: "drop", url: staleUrl };
  }
  if (!peer.reachable) return NONE;
  // Pairing would also switch on an environment the person switched off.
  const pair: LanPeerStep =
    peer.access === "full-access" && entry?.enabled !== false
      ? { type: "pair", peer, staleUrl: sameOrigin(staleUrl, peer.url) ? null : staleUrl }
      : NONE;
  const sameConnection = known?.connectedAt === DateTime.toEpochMillis(peer.connectedAt);
  if (sameConnection && known.added) {
    // Without the route this app added, the person removed it.
    if (entry === undefined || saved === undefined || sameOrigin(staleUrl, peer.url)) return NONE;
    const firstDirect = connectionRoutes(entry).find(
      ({ target }) => target._tag === "BearerConnectionTarget",
    );
    // `updateBearer` replaces the first direct address, which may be the person's own.
    return firstDirect !== undefined &&
      connectionRouteId(firstDirect.target) === connectionRouteId(saved.target)
      ? { type: "move", peer }
      : pair;
  }
  // The app had it for this connection, so the person removed it.
  return entry === undefined && sameConnection ? NONE : pair;
}

/** Whether the person removed a computer from this app that it could add back. */
export const canAddLanPeer = (
  peer: LanPeer,
  entry: ConnectionCatalogEntry | undefined,
  known: AdoptedLanPeer | undefined,
): boolean =>
  entry === undefined &&
  peer.reachable &&
  peer.access === "full-access" &&
  known?.connectedAt === DateTime.toEpochMillis(peer.connectedAt);

/** What disconnecting a computer does to its environment in this app. */
export function lanDisconnectLoss(input: {
  readonly entry: ConnectionCatalogEntry | undefined;
  readonly known: AdoptedLanPeer | undefined;
  readonly hasUnsentDrafts: boolean;
}): "none" | "removed" | "kept" {
  const { entry, known } = input;
  const route = known?.url && entry !== undefined ? lanRouteAt(entry, known.url) : undefined;
  if (entry === undefined || route === undefined) return "none";
  const others = routesAfterRemoving(connectionRoutes(entry), connectionRouteId(route.target));
  if (others.length > 0) return "none";
  return input.hasUnsentDrafts ? "kept" : "removed";
}

const FIRST_RETRY_MS = 5_000;
const LONGEST_RETRY_MS = 10 * 60_000;

/** How long a computer is left alone after its `failures`th failure in a row. */
export const lanPeerRetryDelay = (failures: number): number =>
  Math.min(FIRST_RETRY_MS * 4 ** (failures - 1), LONGEST_RETRY_MS);
