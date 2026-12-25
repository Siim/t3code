import {
  clearEndedAsks,
  offersLanConnect,
  pickLanEnvironment,
} from "@t3tools/client-runtime/lan-network";
import { createLanEnvironmentAtoms, lanCallFailure } from "@t3tools/client-runtime/state/lan";
import { type AtomCommandResult, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthAccessReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LanSnapshot } from "@t3tools/contracts/lan";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { m } from "../i18n/messages.ts";
import { environmentPresentations } from "./environments.ts";
import { useOptionalAtomValue } from "./optionalAtom.ts";
import { peerLinkEnvironment } from "./peerLinks.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, sessionHasScope } from "./server.ts";
import { connectedEnvironmentIdsAtom } from "./threadList.ts";

export const lanEnvironment = createLanEnvironmentAtoms(connectionAtomRuntime, peerLinkEnvironment);

/** The local network as `environmentId` sees it; null without one, or until it answers. */
export function useLanSnapshot(environmentId: EnvironmentId | null): LanSnapshot | null {
  const result = useOptionalAtomValue(
    environmentId === null ? null : lanEnvironment.snapshot({ environmentId, input: {} }),
  );
  return result === null ? null : AsyncResult.getOrElse(result, () => null);
}

/** What to show for a call that failed; null when it worked or was interrupted. */
export function lanFailureText(result: AtomCommandResult<unknown, unknown>): string | null {
  const failure = lanCallFailure(result);
  return failure === null ? null : m(failure);
}

/** Clears asks that ended, once the person leaves the list. */
export function clearEndedLanAsks(environmentId: EnvironmentId): void {
  const snapshot = AsyncResult.getOrElse(
    appAtomRegistry.get(lanEnvironment.snapshot({ environmentId, input: {} })),
    () => null,
  );
  const input = snapshot === null ? null : clearEndedAsks(snapshot);
  if (input === null) return;
  void runAtomCommand(
    appAtomRegistry,
    lanEnvironment.cancel,
    { environmentId, input },
    { reportFailure: false },
  );
}

/** Where "Connect your network" works, given the environment on screen; null when nowhere. */
export const connectNetworkEnvironmentIdAtom = Atom.family((onScreen: EnvironmentId | null) =>
  Atom.make((get) =>
    pickLanEnvironment({
      onScreen,
      environments: get(environmentPresentations.presentationsAtom),
      mayAsk: (environmentId) => get(lanEnvironment.ask.permissionAtom(environmentId)),
    }),
  ).pipe(Atom.withLabel(`nitro:connect-network-environment:${onScreen}`)),
);

const followLinksAtom = Atom.family((environmentId: EnvironmentId) => {
  const snapshotAtom = Atom.make((get): LanSnapshot | null => {
    const presentation = get(environmentPresentations.presentationAtom(environmentId));
    if (!offersLanConnect(presentation?.serverConfig)) return null;
    const session = get(environmentSession.sessionStateAtom(environmentId));
    if (!sessionHasScope(session, AuthAccessReadScope)) return null;
    const snapshot = get(lanEnvironment.snapshot({ environmentId, input: {} }));
    return AsyncResult.getOrElse(snapshot, () => null);
  });
  return lanEnvironment.followLinks(environmentId, snapshotAtom);
});

/** While mounted, keeps the links of connected environments in step with their computers. */
export const followLanLinksAtom = Atom.make((get): void => {
  for (const environmentId of get(connectedEnvironmentIdsAtom)) {
    get.mount(followLinksAtom(environmentId));
  }
}).pipe(Atom.withLabel("nitro:follow-lan-links"));

interface LanRequestRow {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly snapshot: LanSnapshot;
}

const NO_REQUEST_ROWS: ReadonlyArray<LanRequestRow> = [];

/** Connected environments that hold requests this phone may answer. */
export const lanRequestRowsAtom = Atom.make((get) => {
  const rows = [...get(environmentPresentations.presentationsAtom)].flatMap(
    ([environmentId, presentation]): ReadonlyArray<LanRequestRow> => {
      if (
        presentation.connection.phase !== "connected" ||
        !offersLanConnect(presentation.serverConfig) ||
        !get(lanEnvironment.answer.permissionAtom(environmentId))
      ) {
        return [];
      }
      const snapshot = AsyncResult.getOrElse(
        get(lanEnvironment.snapshot({ environmentId, input: {} })),
        () => null,
      );
      return snapshot === null || snapshot.requests.length === 0
        ? []
        : [{ environmentId, environmentLabel: presentation.entry.target.label, snapshot }];
    },
  );
  return rows.length === 0 ? NO_REQUEST_ROWS : rows;
}).pipe(Atom.withLabel("nitro:lan-request-rows"));
