import { useAtomValue } from "@effect/atom-react";
import {
  askableMachines,
  LAN_NOT_ALLOWED_TEXT,
  lanConnectStep,
  lanNothingFoundText,
  lanVisibility,
  offersLanConnect,
} from "@t3tools/client-runtime/lan-network";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LanSnapshot } from "@t3tools/contracts/lan";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { type ReactNode, type Ref, useId, useRef, useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironment } from "../../state/environments";
import {
  closeConnectNetwork,
  type ConnectNetworkRequest,
  namesLanComputerAtom,
  sameComputerEnvironmentIdAtom,
  useLanSnapshot,
} from "../../state/lan";
import { useEnvironmentScopeDenied } from "../../state/session";
import { Button } from "../ui/button";
import { Dialog, DialogFooter, DialogPanel, DialogPopup } from "../ui/dialog";
import { Switch } from "../ui/switch";
import { ConnectNetworkAsks } from "./ConnectNetworkAsks";
import { ConnectNetworkHeader } from "./ConnectNetworkHeader";
import { ConnectNetworkPicker, useLanPicker } from "./ConnectNetworkPicker";
import { AddByAddress, NothingFound } from "./NothingFound";
import { useClearEndedAsks, useLanActions } from "./useLanActions";

export function ConnectNetworkDialog({ request }: { readonly request: ConnectNetworkRequest }) {
  const { environmentId } = request;
  const snapshot = useLanSnapshot(environmentId);
  const asksRef = useRef<HTMLUListElement>(null);
  const clearEnded = useClearEndedAsks();
  const close = () => {
    closeConnectNetwork(request);
    clearEnded(environmentId, snapshot);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      {/* With asks listed, no button starts focused: a held Enter must not confirm codes. */}
      <DialogPopup className="max-w-md" initialFocus={() => asksRef.current ?? true}>
        <ConnectNetwork
          environmentId={environmentId}
          snapshot={snapshot}
          asksRef={asksRef}
          onClose={close}
        />
      </DialogPopup>
    </Dialog>
  );
}

function ConnectNetwork({
  environmentId,
  snapshot,
  asksRef,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: LanSnapshot | null;
  readonly asksRef: Ref<HTMLUListElement>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const environment = useEnvironment(environmentId);
  const isThisComputer = useAtomValue(sameComputerEnvironmentIdAtom) === environmentId;
  const mayNotAsk = useEnvironmentScopeDenied(environmentId, AuthAccessWriteScope);
  const actions = useLanActions(environmentId);
  const [askingMore, setAskingMore] = useState(false);
  // Here, above the steps, so nothing the person picked is lost when the step changes.
  const picker = useLanPicker();
  const [addingByAddress, setAddingByAddress] = useState(false);

  const config = environment?.serverConfig ?? null;
  const computer = environment?.label ?? "";
  const from = useAtomValue(namesLanComputerAtom(environmentId)) ? computer : null;

  const step = (): ReactNode => {
    if (environment === null || environment.connection.phase !== "connected") {
      return (
        <Notice onClose={onClose}>
          <T>T3 Code is not connected to that computer right now.</T>
        </Notice>
      );
    }
    if (
      config?.managedPolicy?.limits?.linkedEnvironments === false ||
      snapshot?.discovery === "policy"
    ) {
      return <Notice onClose={onClose}>{m(LAN_NOT_ALLOWED_TEXT)}</Notice>;
    }
    if (config !== null && !offersLanConnect(config)) {
      return (
        <Notice onClose={onClose}>
          {gt`Update T3 Code on ${{ computer }} to connect it to your network.`}
        </Notice>
      );
    }
    if (mayNotAsk) {
      return (
        <Notice onClose={onClose}>
          {gt`This connection does not have permission to connect ${{ computer }} to others. Open T3 Code on that computer instead.`}
        </Notice>
      );
    }
    if (config === null || snapshot === null) {
      return (
        <Notice from={from} onClose={onClose}>
          <T>Looking for computers…</T>
        </Notice>
      );
    }

    if (lanConnectStep(snapshot, askingMore) === "compare") {
      return (
        <ConnectNetworkAsks
          environmentId={environmentId}
          from={from}
          snapshot={snapshot}
          actions={actions}
          listRef={asksRef}
          onAskMore={() => setAskingMore(true)}
          onClose={onClose}
        />
      );
    }
    const isOff = snapshot.discovery === "off";
    if (isOff || askableMachines(snapshot).length === 0) {
      const visibility = { config, snapshot, environment: computer };
      const text = lanNothingFoundText(visibility, locale, m);
      if (lanVisibility(visibility, m).problem !== undefined) {
        return (
          <Notice onClose={onClose} panel={<AddByAddress onOpenChange={setAddingByAddress} />}>
            {text}
          </Notice>
        );
      }
      return isOff ? (
        <DiscoveryOff
          environmentId={environmentId}
          computer={computer}
          text={text}
          onClose={onClose}
        />
      ) : (
        <NothingFound
          from={from}
          text={text}
          onAddingChange={setAddingByAddress}
          onClose={onClose}
        />
      );
    }
    return (
      <ConnectNetworkPicker
        environmentId={environmentId}
        computer={isThisComputer ? null : computer}
        from={from}
        snapshot={snapshot}
        picker={picker}
        actions={actions}
        onAsked={() => setAskingMore(false)}
        onBack={snapshot.asks.length > 0 ? () => setAskingMore(false) : null}
        onClose={onClose}
      />
    );
  };
  return <Held hold={addingByAddress}>{step()}</Held>;
}

/** Keeps showing what was there when `hold` began, so what someone types in it is not lost. */
function Held({ hold, children }: { readonly hold: boolean; readonly children: ReactNode }) {
  const [shown, setShown] = useState(children);
  if (!hold && shown !== children) setShown(children);
  return hold ? shown : children;
}

/** One sentence in place of the list, with what helps under it. */
function Notice({
  from = null,
  onClose,
  panel,
  children,
}: {
  readonly from?: string | null;
  readonly onClose: () => void;
  readonly panel?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <>
      <ConnectNetworkHeader from={from}>{children}</ConnectNetworkHeader>
      {panel === undefined ? null : <DialogPanel>{panel}</DialogPanel>}
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={onClose}>
          <T context="button, closes the dialog">Close</T>
        </Button>
      </DialogFooter>
    </>
  );
}

function DiscoveryOff({
  environmentId,
  computer,
  text,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly computer: string;
  readonly text: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const labelId = useId();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const policy = useEnvironment(environmentId)?.serverConfig?.managedPolicy;
  if (policy !== undefined && isManagedSettingPath(policy, "enableLanDiscovery")) {
    return (
      <Notice onClose={onClose}>
        {gt`${{ organization: policy.organization }} manages whether ${{ computer }} is visible on your network, and it is off.`}
      </Notice>
    );
  }
  return (
    <Notice
      onClose={onClose}
      panel={
        <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-sm">
          <span id={labelId} className="font-medium">
            <T>Visible on your network</T>
          </span>
          <Switch
            aria-labelledby={labelId}
            checked={false}
            onCheckedChange={() => updateSettings({ enableLanDiscovery: true })}
          />
        </div>
      }
    >
      {text}
    </Notice>
  );
}
