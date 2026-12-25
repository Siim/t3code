import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  lanRequestKey,
  offersLanConnect,
  type PendingLanRequest,
  pendingLanRequests,
} from "@t3tools/client-runtime/lan-network";
import { AuthAccessReadScope, AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";

import { useNowMinute } from "../../hooks/useNowMinute";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironments } from "../../state/environments";
import { lanSnapshotAtom } from "../../state/lan";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentsWithScope } from "../../state/session";

const lanSnapshotsAtom = environmentAtomList("web-lan-snapshots", lanSnapshotAtom);

interface LanHost {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}

const connectedLanHostsAtom = Atom.make((get): ReadonlyArray<LanHost> =>
  [...get(environmentPresentations.presentationsAtom)].flatMap(([environmentId, presentation]) =>
    presentation.connection.phase === "connected" && offersLanConnect(presentation.serverConfig)
      ? [{ environmentId, environmentLabel: presentation.entry.target.label }]
      : [],
  ),
).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("web-lan-hosts"));

/** Epoch ms at the start of the current minute, on that environment's clock. */
export function useServerMinute(environmentId: EnvironmentId): number {
  return toServerClock(environmentId, Date.parse(`${useNowMinute()}:00.000Z`));
}

/** Requests from other computers that this client may answer, oldest first. */
export function usePendingLanRequests(): ReadonlyArray<PendingLanRequest> {
  const connected = useAtomValue(connectedLanHostsAtom);
  const answerable = useEnvironmentsWithScope(connected, AuthAccessWriteScope);
  const hosts = connected.filter(({ environmentId }) => answerable.has(environmentId));
  const snapshots = useAtomValue(
    lanSnapshotsAtom(environmentIdsKey(hosts.map(({ environmentId }) => environmentId))),
  );
  return pendingLanRequests(
    hosts.map((host, index) => ({ ...host, snapshot: snapshots[index] ?? null })),
    Date.parse(`${useNowMinute()}:00.000Z`),
  );
}

/** The connected environments with a local network this client may look at. */
export function useLanEnvironments() {
  const offering = useEnvironments().environments.filter(
    (environment) =>
      environment.connection.phase === "connected" && offersLanConnect(environment.serverConfig),
  );
  const readable = useEnvironmentsWithScope(offering, AuthAccessReadScope);
  return offering.filter(({ environmentId }) => readable.has(environmentId));
}

/** Requests answered here, or closed here without an answer. */
export const hiddenLanRequestsAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-lan-requests-hidden"),
);

export function hideLanRequest(key: string): void {
  appAtomRegistry.update(hiddenLanRequestsAtom, (hidden) => new Set(hidden).add(key));
}

/** Opens the dialog for a request that was closed without an answer. */
export function reviewLanRequest(pending: Pick<PendingLanRequest, "environmentId" | "request">) {
  const key = lanRequestKey(pending);
  appAtomRegistry.update(
    hiddenLanRequestsAtom,
    (hidden) => new Set([...hidden].filter((entry) => entry !== key)),
  );
}
