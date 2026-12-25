import { useAtomValue } from "@effect/atom-react";
import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LanSnapshot } from "@t3tools/contracts/lan";
import * as DateTime from "effect/DateTime";
import { part, plural, useGT, useLocale } from "gt-react";
import { useEffect, useEffectEvent } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { reachesEnvironment } from "../../connection/onboarding";
import { getClientSettings, updateClientSettings } from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useEnvironmentCatalogReady } from "../../state/environments";
import {
  followLanLinksAtom,
  liveLanSnapshotAtom,
  readAdoptedLanPeers,
  rememberLanPeer,
  removeLanRoute,
  sameComputerEnvironmentIdAtom,
  updateAdoptedLanPeers,
  updateSavedAddress,
} from "../../state/lan";
import { followBalancedAsks, setBalancedAsks, useBalancedAsks } from "../../state/lanBalance";
import { lanPeerRetryDelay, nextLanPeerStep, noteLanPeers } from "../../state/lanPeers.logic";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";
import { useAddLanPeer } from "./useAddLanPeer";

interface Attempt {
  /** The connection it is for, null once the computers are disconnected. */
  readonly connectedAt: number | null;
  /** Set while it runs. */
  readonly done?: Promise<boolean>;
  readonly failures: number;
  readonly retryAt: number;
}
const attempts = new Map<EnvironmentId, Attempt>();
/** Labels of computers added, removed, or kept for their unsent drafts, since the last summary. */
let changed: Record<"added" | "removed" | "kept", ReadonlyArray<string>> = {
  added: [],
  removed: [],
  kept: [],
};
const note = (change: keyof typeof changed, label: string) => {
  changed = { ...changed, [change]: [...changed[change], label] };
};

/** Runs `work` for one computer. False only when it failed: another tab doing it is no failure. */
function attempt(
  environmentId: EnvironmentId,
  { connectedAt, failures }: Pick<Attempt, "connectedAt" | "failures">,
  work: () => Promise<boolean>,
): Promise<boolean> {
  const locked = async () =>
    navigator.locks === undefined
      ? work()
      : navigator.locks.request(
          `t3code:lan-peer:${environmentId}`,
          { ifAvailable: true },
          async (lock) => lock === null || (await work()),
        );
  const run = async () => {
    const succeeded = await locked().catch(() => false);
    if (succeeded) attempts.delete(environmentId);
    else {
      const retryAt = Date.now() + lanPeerRetryDelay(failures + 1);
      attempts.set(environmentId, { connectedAt, failures: failures + 1, retryAt });
    }
    return succeeded;
  };
  const done = run();
  attempts.set(environmentId, { connectedAt, failures, retryAt: 0, done });
  return done;
}

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = window.setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      window.clearTimeout(timer);
      resolve();
    });
  });

/** Repeats `work` until it succeeds, after a running attempt and with longer and longer waits. */
async function settle(
  environmentId: EnvironmentId,
  connectedAt: number | null,
  work: () => Promise<boolean>,
  signal: AbortSignal,
): Promise<void> {
  await attempts.get(environmentId)?.done;
  while (!signal.aborted) {
    const last = attempts.get(environmentId);
    // Connecting anew is a reason to try at once.
    const { failures, retryAt } =
      last?.connectedAt === connectedAt ? last : { failures: 0, retryAt: 0 };
    const wait = retryAt - Date.now();
    if (wait > 0) await pause(wait, signal);
    if (signal.aborted || (await attempt(environmentId, { connectedAt, failures }, work))) return;
  }
}

/**
 * Keeps this app's saved environments in step with the computers this one is connected to over
 * the local network.
 */
export function LanPeerConnector() {
  useAtomValue(followLanLinksAtom);
  const environmentId = useAtomValue(sameComputerEnvironmentIdAtom);
  return environmentId === null ? null : (
    <LanPeerSync key={environmentId} environmentId={environmentId} />
  );
}

function LanPeerSync({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const locale = useLocale();
  const catalogReady = useEnvironmentCatalogReady();
  const snapshot = useAtomValue(liveLanSnapshotAtom(environmentId));
  const balancedAsks = useBalancedAsks();
  const { mayPair, add } = useAddLanPeer(environmentId);
  const quiet = { reportFailure: false, reportDefect: false } as const;
  const reaches = useAtomCommand(reachesEnvironment, quiet);
  const updateAddress = useAtomCommand(updateSavedAddress, quiet);
  const removeRoute = useAtomCommand(removeLanRoute, quiet);

  const adoptedHere = () => readAdoptedLanPeers()[environmentId] ?? {};

  // From what holds now: a retry comes late, and another tab may have done it meanwhile.
  const nextStep = (peerId: EnvironmentId) => {
    const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(peerId);
    const known = adoptedHere()[peerId];
    const snapshot = appAtomRegistry.get(liveLanSnapshotAtom(environmentId));
    return {
      entry,
      known,
      step: nextLanPeerStep({ environmentId: peerId, snapshot, entry, known }),
    };
  };

  const work = async (peerId: EnvironmentId): Promise<boolean> => {
    const { entry, known, step } = nextStep(peerId);
    switch (step.type) {
      case "none":
        return true;
      case "drop": {
        const dropped = await removeRoute({ environmentId: peerId, url: step.url });
        if (dropped._tag !== "Success") return false;
        const kept = dropped.value === "kept" && known !== undefined;
        rememberLanPeer(environmentId, peerId, kept ? { ...known, kept } : null);
        if (dropped.value !== "unaffected") note(dropped.value, entry?.target.label ?? peerId);
        return true;
      }
      case "move": {
        const { url, connectedAt } = step.peer;
        const reached = await reaches({ environmentId: peerId, host: url });
        if (reached._tag !== "Success" || !reached.value) return false;
        const updated = await updateAddress({ environmentId: peerId, httpBaseUrl: url });
        if (updated._tag !== "Success") return false;
        rememberLanPeer(environmentId, peerId, {
          connectedAt: DateTime.toEpochMillis(connectedAt),
          added: true,
          url,
        });
        return true;
      }
      case "pair": {
        const { peer, staleUrl } = step;
        if (!(await add(peer, staleUrl))) return false;
        if (entry === undefined || staleUrl !== null) note("added", peer.label);
        return true;
      }
    }
  };

  const summarize = useEffectEvent(() => {
    if ([...attempts.values()].some(({ done }) => done !== undefined)) return;
    const { added, removed, kept } = changed;
    changed = { added: [], removed: [], kept: [] };
    if (added.length > 0) {
      const computers = formatConjunctionList(added, locale);
      toastManager.add({
        type: "success",
        title: gt`Connected to ${{ computers }}`,
        description: gt`This app can start threads there now.`,
      });
    }
    const left = [...removed, ...kept];
    if (left.length === 0) return;
    const computers = formatConjunctionList(left, locale);
    const drafts = formatConjunctionList(kept, locale);
    toastManager.add({
      type: "info",
      title: gt`Disconnected from ${{ computers }}`,
      description:
        kept.length === 0
          ? gt`${plural(
              { count: left.length },
              {
                one: part`This app no longer lists that computer.`,
                other: part`This app no longer lists those computers.`,
              },
            )}`
          : gt`This app still lists ${{ computers: drafts }}, because you have unsent drafts there. You can remove computers in Settings.`,
    });
  });

  const follow = useEffectEvent(
    (current: LanSnapshot, mayConnect: boolean, signal: AbortSignal) => {
      const { entries } = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
      const adopted = adoptedHere();
      const noted = noteLanPeers({ peers: current.peers, saved: entries, adopted });
      if (noted !== adopted) updateAdoptedLanPeers((all) => ({ ...all, [environmentId]: noted }));
      const connections = new Map(
        current.peers.map((peer) => [peer.environmentId, DateTime.toEpochMillis(peer.connectedAt)]),
      );
      const known = Object.keys(noted) as Array<EnvironmentId>;
      for (const peerId of new Set([...connections.keys(), ...known])) {
        const { type } = nextStep(peerId).step;
        if (type === "none" || (type === "pair" && !mayConnect)) continue;
        void settle(peerId, connections.get(peerId) ?? null, () => work(peerId), signal).then(
          summarize,
        );
      }
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves and removes environments in this client's catalog as the server reports connected computers; a newer report replaces attempts that still wait
  useEffect(() => {
    if (!catalogReady || snapshot === null) return;
    const waiting = new AbortController();
    follow(snapshot, mayPair, waiting.signal);
    return () => waiting.abort();
  }, [catalogReady, snapshot, mayPair]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an ask connects on the server, maybe long after its dialog closed or this app restarted
  useEffect(() => {
    if (snapshot === null || balancedAsks.length === 0) return;
    const { sent, connected } = followBalancedAsks(balancedAsks, environmentId, snapshot.asks);
    if (sent !== balancedAsks) setBalancedAsks(sent);
    if (connected && !getClientSettings().loadBalancingEnabled) {
      void updateClientSettings({ loadBalancingEnabled: true });
    }
  }, [balancedAsks, environmentId, snapshot]);

  return null;
}
