import {
  clearEndedAsks,
  finishableAskIds,
  lanAskAgainInput,
} from "@t3tools/client-runtime/lan-network";
import { lanCallFailure } from "@t3tools/client-runtime/state/lan";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LanAsk, LanAskInput, LanSnapshot } from "@t3tools/contracts/lan";
import * as Arr from "effect/Array";
import { useState } from "react";

import { lanEnvironment } from "../../state/lan";
import { useAtomCommand } from "../../state/use-atom-command";

/** What a person can do in the "Connect your network" dialog, one thing at a time. */
export function useLanActions(environmentId: EnvironmentId) {
  const quiet = { reportFailure: false } as const;
  const sendAsk = useAtomCommand(lanEnvironment.ask, quiet);
  const sendFinish = useAtomCommand(lanEnvironment.finish, quiet);
  const sendCancel = useAtomCommand(lanEnvironment.cancel, quiet);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ReturnType<typeof lanCallFailure>>(null);

  const run = async (command: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    setBusy(true);
    setError(null);
    const result = await command();
    setBusy(false);
    setError(lanCallFailure(result));
    return result._tag === "Success";
  };

  const ask = (input: LanAskInput) => run(() => sendAsk({ environmentId, input }));
  return {
    busy,
    error,
    ask,
    askAgain: (snapshot: LanSnapshot, ended: LanAsk) => ask(lanAskAgainInput(snapshot, ended)),
    cancel: ({ id }: LanAsk) => run(() => sendCancel({ environmentId, input: { askIds: [id] } })),
    /** Finishes the allowed asks of the snapshot whose codes are on screen. */
    finish: async (snapshot: LanSnapshot) => {
      const askIds = finishableAskIds(snapshot);
      if (!Arr.isReadonlyArrayNonEmpty(askIds)) return false;
      return run(() => sendFinish({ environmentId, input: { askIds } }));
    },
  };
}

export type LanActions = ReturnType<typeof useLanActions>;

/** Clears asks that ended, for when the person is done with them. */
export function useClearEndedAsks() {
  const cancel = useAtomCommand(lanEnvironment.cancel, { reportFailure: false });
  return (environmentId: EnvironmentId | null, snapshot: LanSnapshot | null) => {
    const input = snapshot === null ? null : clearEndedAsks(snapshot);
    if (environmentId !== null && input !== null) void cancel({ environmentId, input });
  };
}
