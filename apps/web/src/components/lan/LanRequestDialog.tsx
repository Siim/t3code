import { useAtomValue } from "@effect/atom-react";
import {
  allowLanRequest,
  formatLanCode,
  LAN_AGENTS_ONLY_TEXT,
  LAN_ALLOW_DENIED_TEXT,
  lanAllowArmsAt,
  lanBackAccessText,
  lanReplacesText,
  lanRequestExpiryText,
  lanRequestKey,
  lanRequestOrigin,
  type PendingLanRequest,
} from "@t3tools/client-runtime/lan-network";
import type { LanAnswerInput } from "@t3tools/contracts/lan";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { type ReactNode, useId, useRef, useState } from "react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import {
  lanEnvironment,
  namesLanComputerAtom,
  sameComputerEnvironmentIdAtom,
} from "../../state/lan";
import { useAtomCommand } from "../../state/use-atom-command";
import { accessConfig } from "../auth/ConnectAgentSurface";
import { Alert, AlertDescription } from "../ui/alert";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { LanAccessSelect } from "./LanAccessSelect";
import { lanCallWorked } from "./lanFailureToast";
import { useServerMinute } from "./lanRequests";

export function LanRequestDialog({
  pending,
  onClose,
}: {
  readonly pending: PendingLanRequest | null;
  readonly onClose: () => void;
}) {
  const popupRef = useRef<HTMLDivElement>(null);
  return (
    <AlertDialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {/* The dialog takes focus itself: it can open while someone types, and Enter must not answer. */}
      <AlertDialogPopup ref={popupRef} className="max-w-md" initialFocus={popupRef}>
        {pending === null ? null : (
          <LanRequestQuestion key={lanRequestKey(pending)} pending={pending} onAnswered={onClose} />
        )}
      </AlertDialogPopup>
    </AlertDialog>
  );
}

function LanRequestQuestion({
  pending: { environmentId, environmentLabel, request },
  onAnswered,
}: {
  readonly pending: PendingLanRequest;
  readonly onAnswered: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const id = useId();
  const isThisComputer = useAtomValue(sameComputerEnvironmentIdAtom) === environmentId;
  const named = useAtomValue(namesLanComputerAtom(environmentId));
  const [access, setAccess] = useState(request.access);
  const [bothWays, setBothWays] = useState(true);
  const [busy, setBusy] = useState(false);
  const now = useServerMinute(environmentId);
  // Every answer waits, so a double click on one request cannot also answer the next.
  const [armsAt] = useState(lanAllowArmsAt);
  const mayAnswer = useDeadlinePassed(armsAt) && !busy;
  const quiet = { reportFailure: false } as const;
  const send = useAtomCommand(lanEnvironment.answer, quiet);
  const unblock = useAtomCommand(lanEnvironment.unblock, quiet);
  const allow = allowLanRequest(request, { access, bothWays });
  const mayAllow = useAtomValue(
    lanEnvironment.answer.permissionAtom(environmentId, { requestId: request.id, answer: allow }),
  );
  const replaces = lanReplacesText(request);
  const computer = request.label;
  const asking = <bdi>{computer}</bdi>;
  const asked = <bdi>{environmentLabel}</bdi>;

  const answer = async (choice: LanAnswerInput["answer"], failureTitle: string) => {
    setBusy(true);
    const result = await send({
      environmentId,
      input: { requestId: request.id, answer: choice },
    });
    const worked = await lanCallWorked(result, failureTitle);
    // Stays busy once answered: the buttons are still there while the dialog closes.
    if (worked) onAnswered();
    else setBusy(false);
    return worked;
  };
  const allowIt = async () => {
    if (await answer(allow, gt`Could not allow ${{ computer }}`)) {
      toastManager.add({
        type: "success",
        title: gt`Now confirm the code on ${{ computer }}`,
      });
    }
  };
  const blockIt = async () => {
    if (!(await answer({ type: "block" }, gt`Could not block ${{ computer }}`))) return;
    const toastId = toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Blocked ${{ computer }}`,
        description: gt`It cannot ask to connect until you unblock it in Settings.`,
        actionProps: {
          children: gt({ context: "verb, unblocks a computer that was just blocked" })`Undo`,
          onClick: () => {
            toastManager.close(toastId);
            void unblock({
              environmentId,
              input: { environmentId: request.environmentId },
            }).then((result) => lanCallWorked(result, gt`Could not unblock ${{ computer }}`));
          },
        },
        data: { hideCopyButton: true },
      }),
    );
  };

  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>
          {named ? (
            <T>
              <Var>{asking}</Var> wants to connect to <Var>{asked}</Var>
            </T>
          ) : (
            <T>
              <Var>{asking}</Var> wants to connect
            </T>
          )}
        </AlertDialogTitle>
        <AlertDialogDescription>
          <T>
            Allow only if <Var>{asking}</Var> shows this code.
          </T>
          <span className="sr-only"> {request.code.split("").join(" ")}</span>
        </AlertDialogDescription>
      </AlertDialogHeader>
      <div className="min-h-0 overflow-y-auto overscroll-contain">
        <div className="space-y-1 px-6 pb-5 text-center">
          <p
            aria-hidden
            dir="ltr"
            className="font-mono text-4xl font-medium tracking-wide text-foreground tabular-nums select-text"
          >
            {formatLanCode(request.code)}
          </p>
          <p className="text-xs text-muted-foreground">{lanRequestOrigin(request)}</p>
          <p className="text-xs text-muted-foreground">{m(lanRequestExpiryText(request, now))}</p>
        </div>
        {replaces === null ? null : (
          <div className="px-6 pb-5">
            <Alert variant="warning">
              <TriangleAlertIcon />
              <AlertDescription>{m(replaces)}</AlertDescription>
            </Alert>
          </div>
        )}
        <AccessRow
          id={`${id}-access`}
          title={
            isThisComputer ? (
              <T>
                <Var>{asking}</Var> can use this computer
              </T>
            ) : (
              <T>
                <Var>{asking}</Var> can use <Var>{asked}</Var>
              </T>
            )
          }
          description={
            !mayAllow
              ? m(LAN_ALLOW_DENIED_TEXT)
              : access === "full-access"
                ? gt`Runs commands and edits files as you`
                : m(accessConfig[access].description)
          }
        >
          <LanAccessSelect
            value={access}
            most={request.access}
            onChange={setAccess}
            labelledBy={`${id}-access`}
            disabled={busy}
          />
        </AccessRow>
        {request.backAccess === null ? null : (
          <AccessRow
            id={`${id}-back`}
            title={
              isThisComputer ? (
                <T>
                  This computer can use <Var>{asking}</Var>
                </T>
              ) : (
                <T>
                  <Var>{asked}</Var> can use <Var>{asking}</Var>
                </T>
              )
            }
            description={lanBackAccessText(
              request,
              (level) => m(accessConfig[level].label),
              locale,
              m,
            )}
          >
            <Switch
              checked={bothWays}
              onCheckedChange={setBothWays}
              aria-labelledby={`${id}-back`}
              disabled={busy}
            />
          </AccessRow>
        )}
        {access === "full-access" ? null : (
          <p className="border-t px-6 py-3 text-xs text-muted-foreground">
            {m(LAN_AGENTS_ONLY_TEXT)}
          </p>
        )}
      </div>
      <AlertDialogFooter>
        <Button variant="ghost-muted" disabled={!mayAnswer} onClick={() => void blockIt()}>
          {gt({ context: "verb, refuses every request from a computer" })`Block`}
        </Button>
        <Button
          variant="outline"
          disabled={!mayAnswer}
          onClick={() => void answer({ type: "decline" }, gt`Could not answer ${{ computer }}`)}
        >
          <T>Not now</T>
        </Button>
        <Button disabled={!mayAnswer || !mayAllow} onClick={() => void allowIt()}>
          {gt({ context: "verb, lets another computer connect" })`Allow`}
        </Button>
      </AlertDialogFooter>
    </>
  );
}

function AccessRow({
  id,
  title,
  description,
  children,
}: {
  readonly id: string;
  readonly title: ReactNode;
  readonly description: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-4 border-t px-6 py-3">
      <div className="min-w-0 flex-1 space-y-0.5">
        <p id={id} className="wrap-anywhere text-sm font-medium text-foreground">
          {title}
        </p>
        <p className="wrap-anywhere text-xs text-muted-foreground">{description}</p>
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}
