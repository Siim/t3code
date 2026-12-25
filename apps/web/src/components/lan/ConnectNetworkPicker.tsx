import { useAtomValue } from "@effect/atom-react";
import {
  askComputersLabel,
  LAN_ASK_DEFAULTS,
  lanAccessText,
  lanAskInput,
  lanBothWaysText,
  lanGiveBackCheck,
  lanOsName,
  toggleComputer,
  unaskedMachines,
} from "@t3tools/client-runtime/lan-network";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LanSnapshot } from "@t3tools/contracts/lan";
import { part, plural, useGT, useMessages } from "gt-react";
import { type ReactNode, useId, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { lanEnvironment } from "../../state/lan";
import { prepareBalancedAsks } from "../../state/lanBalance";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { DialogFooter, DialogPanel } from "../ui/dialog";
import { Switch } from "../ui/switch";
import { ConnectNetworkHeader } from "./ConnectNetworkHeader";
import { LanAccessSelect } from "./LanAccessSelect";
import type { LanActions } from "./useLanActions";

/** What the person picked. The dialog holds it, since the picker comes and goes. */
export function useLanPicker() {
  const [unchecked, setUnchecked] = useState<ReadonlySet<EnvironmentId>>(new Set());
  const [access, setAccess] = useState(LAN_ASK_DEFAULTS.access);
  const [wantsBothWays, setWantsBothWays] = useState(LAN_ASK_DEFAULTS.bothWays);
  const [wantsBalance, setWantsBalance] = useState(true);
  return {
    unchecked,
    setUnchecked,
    access,
    setAccess,
    wantsBothWays,
    setWantsBothWays,
    wantsBalance,
    setWantsBalance,
  };
}

export function ConnectNetworkPicker({
  environmentId,
  computer,
  from,
  snapshot,
  picker,
  actions,
  onAsked,
  onBack,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  /** The asking computer's name, or null when this app runs on it. */
  readonly computer: string | null;
  /** The same name when it has to be shown. */
  readonly from: string | null;
  readonly snapshot: LanSnapshot;
  readonly picker: ReturnType<typeof useLanPicker>;
  readonly actions: LanActions;
  readonly onAsked: () => void;
  /** Back to the asks under way, when there are some. */
  readonly onBack: (() => void) | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const rowId = useId();
  const { unchecked, access, wantsBalance } = picker;
  const machines = unaskedMachines(snapshot);
  const balancing = useClientSettings((settings) => settings.loadBalancingEnabled);
  const mayGiveBack = useAtomValue(
    lanEnvironment.ask.permissionAtom(environmentId, lanGiveBackCheck(access)),
  );
  const bothWays = picker.wantsBothWays && mayGiveBack;
  const input = lanAskInput({ machines, unchecked, access, bothWays });
  // Only computers this app reaches can take its threads, and it adds those itself.
  const offersBalance = computer === null && !balancing;
  const balance = offersBalance && wantsBalance && access === "full-access";

  const submit = async () => {
    if (actions.busy || input === null) return;
    const asked = machines.filter((machine) => !unchecked.has(machine.environmentId));
    const noteBalanced = balance
      ? prepareBalancedAsks(
          environmentId,
          snapshot,
          asked.map((machine) => machine.environmentId),
        )
      : null;
    if (!(await actions.ask(input))) return;
    noteBalanced?.();
    onAsked();
  };

  return (
    <>
      <ConnectNetworkHeader from={from}>
        {gt`${plural(
          { count: machines.length },
          {
            one: part`${{ count: machines.length }} computer running T3 Code found`,
            other: part`${{ count: machines.length }} computers running T3 Code found`,
          },
        )}`}
      </ConnectNetworkHeader>
      <DialogPanel>
        <form
          id={formId}
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <ul aria-label={gt`Computers to ask`} className="divide-y rounded-lg border">
            {machines.map((machine) => {
              const os = lanOsName(machine.os);
              return (
                <li key={machine.id}>
                  <label className="flex min-h-12 cursor-pointer items-center gap-2.5 px-3 py-2 text-sm">
                    <Checkbox
                      checked={!unchecked.has(machine.environmentId)}
                      disabled={actions.busy}
                      onCheckedChange={() =>
                        picker.setUnchecked((current) => toggleComputer(current, machine))
                      }
                    />
                    <span className="min-w-0 flex-1">
                      <span dir="auto" className="block truncate font-medium">
                        {machine.label}
                      </span>
                      {os === null ? null : (
                        <span className="block text-xs text-muted-foreground">{os}</span>
                      )}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
          <div className="divide-y rounded-lg border">
            <OptionRow
              id={`${rowId}-access`}
              title={gt`Access`}
              description={gt`What agents may do there`}
            >
              <LanAccessSelect
                value={access}
                onChange={picker.setAccess}
                labelledBy={`${rowId}-access-label`}
                disabled={actions.busy}
              />
            </OptionRow>
            <OptionRow
              id={`${rowId}-both`}
              title={gt`Both ways`}
              description={m(lanBothWaysText(computer, mayGiveBack))}
            >
              <Switch
                aria-labelledby={`${rowId}-both-label`}
                aria-describedby={`${rowId}-both-description`}
                checked={bothWays}
                disabled={actions.busy || !mayGiveBack}
                onCheckedChange={picker.setWantsBothWays}
              />
            </OptionRow>
            {offersBalance ? (
              <OptionRow
                id={`${rowId}-balance`}
                title={gt`Balance new threads`}
                description={
                  access === "full-access"
                    ? gt`Start new threads on the computer with the most free capacity`
                    : gt`Needs full access`
                }
              >
                <Switch
                  aria-labelledby={`${rowId}-balance-label`}
                  aria-describedby={`${rowId}-balance-description`}
                  checked={balance}
                  disabled={actions.busy || access !== "full-access"}
                  onCheckedChange={picker.setWantsBalance}
                />
              </OptionRow>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">
            {m(lanAccessText({ access, bothWays, environment: computer }))}
          </p>
          {actions.error === null ? null : (
            <p role="alert" className="text-sm text-destructive">
              {m(actions.error)}
            </p>
          )}
        </form>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={onBack ?? onClose}>
          {onBack === null ? gt`Cancel` : gt({ context: "button, returns to the last step" })`Back`}
        </Button>
        <Button type="submit" form={formId} disabled={actions.busy || input === null}>
          {m(askComputersLabel(input?.machineIds.length ?? 0))}
        </Button>
      </DialogFooter>
    </>
  );
}

/** Its control names itself by `${id}-label` and `${id}-description`. */
function OptionRow({
  id,
  title,
  description,
  children,
}: {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-h-12 items-center justify-between gap-3 px-3 py-2 text-sm">
      <div className="min-w-0">
        <div id={`${id}-label`} className="font-medium">
          {title}
        </div>
        <div id={`${id}-description`} className="text-xs text-muted-foreground">
          {description}
        </div>
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}
