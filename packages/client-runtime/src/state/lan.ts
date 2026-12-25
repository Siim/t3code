import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LanSnapshot } from "@t3tools/contracts/lan";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { Marked } from "../errors/translatable.ts";
import { lanErrorText } from "../lanNetwork.ts";
import type { createPeerLinkEnvironmentAtoms } from "./peerLinks.ts";
import {
  type AtomCommandResult,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./runtime.ts";

/** What to show for a call that failed; null when it worked, or its connection went away. */
export const lanCallFailure = (result: AtomCommandResult<unknown, unknown>): Marked | null =>
  result._tag === "Success" || isAtomCommandInterrupted(result)
    ? null
    : lanErrorText(squashAtomCommandFailure(result));

/** Differs when computers were connected, disconnected or connected anew. */
const connectedKey = ({ peers }: LanSnapshot): string =>
  peers
    .map(({ environmentId, connectedAt }) =>
      JSON.stringify([environmentId, DateTime.toEpochMillis(connectedAt)]),
    )
    .sort()
    .join();

/** A server lists a computer just before it links to it, so one read at once can be too early. */
const LINK_READS_MS = [0, 3_000, 15_000];

/** The local network as one environment sees it, and what a person can do about it there. */
export function createLanEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  /** The app's own peer link atoms, reread when connecting or disconnecting changes the links. */
  peerLinks?: Pick<ReturnType<typeof createPeerLinkEnvironmentAtoms>, "list" | "names">,
) {
  const rereadLinks = (environmentId: EnvironmentId, registry: AtomRegistry.AtomRegistry) => {
    if (peerLinks === undefined) return;
    registry.refresh(peerLinks.list({ environmentId, input: {} }));
    registry.refresh(peerLinks.names({ environmentId, input: {} }));
  };
  const refreshLinks = (
    { environmentId }: { readonly environmentId: EnvironmentId },
    registry: AtomRegistry.AtomRegistry,
  ) => Effect.sync(() => rereadLinks(environmentId, registry));
  return {
    snapshot: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:lan:snapshot",
      tag: WS_METHODS.lanSubscribe,
    }),
    ask: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:lan:ask",
      tag: WS_METHODS.lanAsk,
    }),
    finish: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:lan:finish",
      tag: WS_METHODS.lanFinish,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.askIds]),
      },
      onSuccess: refreshLinks,
    }),
    cancel: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:lan:cancel",
      tag: WS_METHODS.lanCancel,
    }),
    answer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:lan:answer",
      tag: WS_METHODS.lanAnswer,
      // One answer per request at a time.
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.requestId]),
      },
    }),
    unblock: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:lan:unblock",
      tag: WS_METHODS.lanUnblock,
    }),
    forget: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:lan:forget",
      tag: WS_METHODS.lanForget,
      onSuccess: refreshLinks,
    }),
    /**
     * While mounted, rereads what `environmentId` links to when the computers connected in
     * `snapshot` change. That happens without a command from this client, such as when it only
     * allowed a request, and the server does not push links.
     */
    followLinks: (environmentId: EnvironmentId, snapshot: Atom.Atom<LanSnapshot | null>) =>
      Atom.make((get): void => {
        let known: string | null = null;
        let reads: ReadonlyArray<ReturnType<typeof setTimeout>> = [];
        const stop = () => reads.forEach((read) => clearTimeout(read));
        get.addFinalizer(stop);
        get.subscribe(
          snapshot,
          (current) => {
            if (current === null) return;
            const previous = known;
            known = connectedKey(current);
            if (previous === null || previous === known) return;
            stop();
            reads = LINK_READS_MS.map((delay) =>
              // oxlint-disable-next-line effecttsgo/global-timers -- Atom subscriptions run outside an Effect runtime.
              setTimeout(() => rereadLinks(environmentId, get.registry), delay),
            );
          },
          { immediate: true },
        );
      }).pipe(Atom.withLabel(`environment-data:lan:follow-links:${environmentId}`)),
  };
}
