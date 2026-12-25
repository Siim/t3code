import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LanPeer } from "@t3tools/contracts/lan";
import * as DateTime from "effect/DateTime";

import { reachesEnvironment } from "../../connection/onboarding";
import { rememberLanPeer, removeLanRoute } from "../../state/lan";
import { usePairLinkedEnvironment } from "../../state/pairLinkedEnvironment";
import { useAtomCommand } from "../../state/use-atom-command";

/** Adds computers connected to `environmentId`, the one this app runs on, to this app. */
export function useAddLanPeer(environmentId: EnvironmentId) {
  const { mayPair, pair } = usePairLinkedEnvironment(environmentId);
  const quiet = { reportFailure: false, reportDefect: false } as const;
  const reaches = useAtomCommand(reachesEnvironment, quiet);
  const removeRoute = useAtomCommand(removeLanRoute, quiet);
  /** `staleUrl` is an earlier LAN route to drop once the new one is saved. */
  const add = async (peer: LanPeer, staleUrl: string | null = null): Promise<boolean> => {
    // Pairing takes any address that answers, and only this one is the LAN route.
    const reached = await reaches({ environmentId: peer.environmentId, host: peer.url });
    if (reached._tag !== "Success" || !reached.value) return false;
    if ((await pair(peer)).type !== "connected") return false;
    // Only now, or the environment would be removed and added again.
    if (staleUrl !== null) {
      await removeRoute({ environmentId: peer.environmentId, url: staleUrl });
    }
    rememberLanPeer(environmentId, peer.environmentId, {
      connectedAt: DateTime.toEpochMillis(peer.connectedAt),
      added: true,
      url: peer.url,
    });
    return true;
  };
  return { mayPair, add };
}
