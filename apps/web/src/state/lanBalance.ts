import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LanAsk, LanSnapshot } from "@t3tools/contracts/lan";
import * as Schema from "effect/Schema";

import {
  readLocalStorageValue,
  useLocalStorage,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";

/** An ask sent from this app's picker with "Balance new threads" on. */
const BalancedAsk = Schema.Struct({
  /** The environment that sent it. */
  askedBy: Schema.String,
  /** The environment it asked. */
  environmentId: Schema.String,
  /** The ended ask to the same computer that it takes the place of. */
  replaced: Schema.NullOr(Schema.String),
  /** Null until the server lists it. */
  askId: Schema.NullOr(Schema.String),
});
type BalancedAsk = typeof BalancedAsk.Type;

const BalancedAsks = Schema.Array(BalancedAsk);
type BalancedAsks = typeof BalancedAsks.Type;

const BALANCED_ASKS_KEY = "t3code:connect-network:balanced-asks";
const NO_BALANCED_ASKS: BalancedAsks = [];

// Stored, since the codes may be confirmed only after this app restarted.
const updateBalancedAsks = (update: (current: BalancedAsks) => BalancedAsks) =>
  writeLocalStorageValue(BALANCED_ASKS_KEY, update, NO_BALANCED_ASKS, BalancedAsks);

export const setBalancedAsks = (asks: BalancedAsks) => updateBalancedAsks(() => asks);

export const useBalancedAsks = (): BalancedAsks =>
  useLocalStorage(BALANCED_ASKS_KEY, NO_BALANCED_ASKS, BalancedAsks)[0];

export const isBalancedAsk = ({ id }: LanAsk): boolean =>
  readLocalStorageValue(BALANCED_ASKS_KEY, NO_BALANCED_ASKS, BalancedAsks).some(
    ({ askId }) => askId === id,
  );

/** Call before the asks are sent, and what it returns once they were. */
export function prepareBalancedAsks(
  askedBy: EnvironmentId,
  { asks }: LanSnapshot,
  environmentIds: ReadonlyArray<EnvironmentId>,
): () => void {
  const sent = environmentIds.map((environmentId) => ({
    askedBy,
    environmentId,
    replaced: asks.find((ask) => ask.environmentId === environmentId)?.id ?? null,
    askId: null,
  }));
  const asked = new Set<string>(environmentIds);
  return () =>
    updateBalancedAsks((current) => [
      ...current.filter((ask) => ask.askedBy !== askedBy || !asked.has(ask.environmentId)),
      ...sent,
    ]);
}

/**
 * Matches the sent asks with those `askedBy` lists now, and says whether one of them connected
 * with full access. Asks sent from a phone or the CLI match none.
 */
export function followBalancedAsks(
  sent: BalancedAsks,
  askedBy: EnvironmentId,
  asks: ReadonlyArray<LanAsk>,
): { readonly sent: BalancedAsks; readonly connected: boolean } {
  let connected = false;
  const open = sent.flatMap((entry): ReadonlyArray<BalancedAsk> => {
    if (entry.askedBy !== askedBy) return [entry];
    const listed = asks.find((ask) => ask.environmentId === entry.environmentId);
    if (entry.askId === null && (listed === undefined || listed.id === entry.replaced)) {
      return [entry];
    }
    if (listed === undefined || (entry.askId !== null && entry.askId !== listed.id)) return [];
    if (listed.status === "connected") {
      connected ||= listed.access === "full-access";
      return [];
    }
    return [entry.askId === null ? { ...entry, askId: listed.id } : entry];
  });
  const same = open.length === sent.length && open.every((entry, index) => entry === sent[index]);
  return { sent: same ? sent : open, connected };
}
