import {
  askMoreComputersLabel,
  codesMatchedLabel,
  finishableAskIds,
  formatLanCode,
  lanAskRow,
  lanAsksText,
  openAsks,
  unaskedMachines,
} from "@t3tools/client-runtime/lan-network";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LanAsk, LanSnapshot } from "@t3tools/contracts/lan";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { TriangleAlertIcon, XIcon } from "lucide-react";
import { type Ref, useId } from "react";

import { isBalancedAsk, prepareBalancedAsks } from "../../state/lanBalance";
import { Button } from "../ui/button";
import { DialogFooter, DialogPanel } from "../ui/dialog";
import { ConnectNetworkHeader } from "./ConnectNetworkHeader";
import type { LanActions } from "./useLanActions";

/** The asks under way, live, each with the code to compare on that computer. */
export function ConnectNetworkAsks({
  environmentId,
  from,
  snapshot,
  actions,
  listRef,
  onAskMore,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly from: string | null;
  readonly snapshot: LanSnapshot;
  readonly actions: LanActions;
  readonly listRef: Ref<HTMLUListElement>;
  readonly onAskMore: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const formId = useId();
  const finishable = finishableAskIds(snapshot).length;
  const unasked = unaskedMachines(snapshot).length;
  const allEnded = openAsks(snapshot).length === 0 && !actions.busy;

  const submit = async () => {
    if (allEnded) return onClose();
    if (!actions.busy) await actions.finish(snapshot);
  };
  const askAgain = async (ask: LanAsk) => {
    const noteBalanced = isBalancedAsk(ask)
      ? prepareBalancedAsks(environmentId, snapshot, [ask.environmentId])
      : null;
    if (await actions.askAgain(snapshot, ask)) noteBalanced?.();
  };

  return (
    <>
      <ConnectNetworkHeader from={from}>{lanAsksText(snapshot, locale, m)}</ConnectNetworkHeader>
      <DialogPanel>
        <form
          id={formId}
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <ul
            ref={listRef}
            tabIndex={-1}
            aria-label={gt`Computers asked`}
            className="divide-y rounded-lg border outline-none"
          >
            {snapshot.asks.map((ask) => (
              <AskRow
                key={ask.id}
                ask={ask}
                actions={actions}
                onAskAgain={() => void askAgain(ask)}
              />
            ))}
          </ul>
          {unasked === 0 ? null : (
            <Button size="sm" variant="ghost-muted" disabled={actions.busy} onClick={onAskMore}>
              {m(askMoreComputersLabel(unasked))}
            </Button>
          )}
          {actions.error === null ? null : (
            <p role="alert" className="text-sm text-destructive">
              {m(actions.error)}
            </p>
          )}
        </form>
      </DialogPanel>
      <DialogFooter variant="bare">
        {allEnded ? null : (
          <Button variant="outline" onClick={onClose}>
            <T context="button, closes the dialog">Close</T>
          </Button>
        )}
        {/* A new button for each meaning: a press begun on one cannot confirm the other. */}
        <Button
          key={allEnded ? "done" : "finish"}
          type="submit"
          form={formId}
          disabled={!allEnded && (actions.busy || finishable === 0)}
        >
          {allEnded ? gt`Done` : m(codesMatchedLabel(finishable))}
        </Button>
      </DialogFooter>
    </>
  );
}

function AskRow({
  ask,
  actions,
  onAskAgain,
}: {
  readonly ask: LanAsk;
  readonly actions: LanActions;
  readonly onAskAgain: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { label } = ask;
  const { text, tone, code, action, warning } = lanAskRow(ask);
  return (
    <li className="flex min-h-14 items-center gap-3 px-3 py-2 text-sm">
      <div className="min-w-0 flex-1">
        <span dir="auto" className="block truncate font-medium">
          {label}
        </span>
        <span
          role="status"
          className={
            tone === "success"
              ? "block text-xs text-success-foreground"
              : tone === "danger"
                ? "block text-xs text-destructive"
                : "block text-xs text-muted-foreground"
          }
        >
          <span className="sr-only">{label} </span>
          {m(text)}
        </span>
        {warning === null ? null : (
          <span className="mt-1 flex items-start gap-1.5 text-xs text-warning-foreground">
            <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span className="wrap-anywhere">{m(warning)}</span>
          </span>
        )}
      </div>
      {code === null ? null : (
        <span>
          <span className="sr-only">{gt`Code ${{ code: code.split("").join(" ") }}`}</span>
          <span aria-hidden dir="ltr" className="font-mono text-xl tabular-nums tracking-wide">
            {formatLanCode(code)}
          </span>
        </span>
      )}
      {action === "cancel" ? (
        <Button
          size="icon-sm"
          variant="ghost"
          disabled={actions.busy}
          aria-label={gt`Cancel the request to ${{ computer: label }}`}
          onClick={() => void actions.cancel(ask)}
        >
          <XIcon />
        </Button>
      ) : null}
      {action === "askAgain" ? (
        <Button
          size="sm"
          variant="outline"
          disabled={actions.busy}
          aria-label={gt`Ask again: ${{ computer: label }}`}
          onClick={onAskAgain}
        >
          <T>Ask again</T>
        </Button>
      ) : null}
    </li>
  );
}
