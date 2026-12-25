import { useAtomValue } from "@effect/atom-react";
import {
  connectLinkedEnvironment,
  type LinkedEnvironmentConnection,
} from "@t3tools/client-runtime/linked-thread";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { connectPairing, reachesEnvironment } from "../connection/onboarding";
import { peerLinkEnvironment } from "./peerLinks";
import { useAtomCommand } from "./use-atom-command";

/** Pairs this client with an environment `viaEnvironmentId` links to, in one step where it can. */
export function usePairLinkedEnvironment(viaEnvironmentId: EnvironmentId) {
  const mayPair = useAtomValue(peerLinkEnvironment.pairClient.permissionAtom(viaEnvironmentId));
  const quiet = { reportFailure: false, reportDefect: false } as const;
  const requestPairing = useAtomCommand(peerLinkEnvironment.pairClient, quiet);
  const reaches = useAtomCommand(reachesEnvironment, quiet);
  const connect = useAtomCommand(connectPairing, quiet);
  const pair = (target: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }): Promise<LinkedEnvironmentConnection> =>
    connectLinkedEnvironment({
      label: target.label,
      requestPairing: async () => {
        // Without it the linking environment refuses; the user can still pair by hand.
        if (!mayPair) return null;
        const result = await requestPairing({
          environmentId: viaEnvironmentId,
          input: { environmentId: target.environmentId },
        });
        return result._tag === "Success" ? result.value : null;
      },
      reaches: async (host) => {
        const result = await reaches({ host, environmentId: target.environmentId });
        return result._tag === "Success" && result.value;
      },
      pair: async ({ host, pairingCode }) => {
        const result = await connect({
          host,
          pairingCode,
          expectedEnvironmentId: target.environmentId,
        });
        return result._tag === "Success";
      },
    });
  return { mayPair, pair };
}
