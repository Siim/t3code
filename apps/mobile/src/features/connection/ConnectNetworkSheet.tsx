import { useAtomValue } from "@effect/atom-react";
import {
  askComputersLabel,
  askMoreComputersLabel,
  clearEndedAsks,
  codesMatchedLabel,
  finishableAskIds,
  LAN_ASK_DEFAULTS,
  lanAccessText,
  lanAskAgainInput,
  lanAskInput,
  lanAskRow,
  lanAsksText,
  lanBothWaysText,
  lanConnectStep,
  lanGiveBackCheck,
  lanNothingFoundText,
  lanOsName,
  openAsks,
  toggleComputer,
  unaskedMachines,
} from "@t3tools/client-runtime/lan-network";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LanAsk, LanMachine, LanSnapshot } from "@t3tools/contracts/lan";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Arr from "effect/Array";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Sheet } from "../../components/ui/Sheet";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import {
  closeConnectNetwork,
  type ConnectNetworkRequest,
  connectNetworkRequestAtom,
  lanEnvironment,
  lanSnapshotAtom,
  markConnectNetworkShown,
} from "../../state/lan";
import { environmentPresentations } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import { LanAccessRow, LanCode, LanProblem, useLanAccessPicker, useLanAction } from "./lanControls";

const QUIET = { reportFailure: false } as const;

/** The sheet `openConnectNetwork` asks for. */
export function ConnectNetworkSheetHost() {
  const request = useAtomValue(connectNetworkRequestAtom);
  return request === null ? null : <ConnectNetworkSheet key={request.id} request={request} />;
}

/**
 * Asks other computers on an environment's network to connect to it. That environment sends the
 * requests and makes the connections; this device only shows them.
 */
function ConnectNetworkSheet({ request }: { readonly request: ConnectNetworkRequest }) {
  const gt = useGT();
  const { environmentId } = request;
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const environment = presentation?.entry.target.label ?? "";
  const connected = presentation?.connection.phase === "connected";
  const config = presentation?.serverConfig ?? null;
  const snapshot = useAtomValue(lanSnapshotAtom(environmentId));
  const cancel = useAtomCommand(lanEnvironment.cancel, QUIET);
  const [open, setOpen] = useState(true);
  const [askingMore, setAskingMore] = useState(false);
  // Held here with the access: the form unmounts whenever the connection drops for a moment.
  const [unchecked, setUnchecked] = useState<ReadonlySet<EnvironmentId>>(() => new Set());
  const [wantsBothWays, setWantsBothWays] = useState(LAN_ASK_DEFAULTS.bothWays);
  const step = snapshot === null ? null : lanConnectStep(snapshot, askingMore);
  const { access, pages, pick } = useLanAccessPicker({
    title: gt`What agents on ${{ environment }} may do there`,
    initial: LAN_ASK_DEFAULTS.access,
    most: "full-access",
  });
  const close = () => setOpen(false);
  // Once the sheet has left, so its list does not empty on the way out.
  const onClosed = () => {
    const input = snapshot === null ? null : clearEndedAsks(snapshot);
    if (input !== null) void cancel({ environmentId, input });
    closeConnectNetwork(request.id);
  };

  return (
    <Sheet
      title={gt`Connect network`}
      open={open}
      onShown={() => markConnectNetworkShown(request.id)}
      onClose={onClosed}
      fullHeight
      pages={connected && step === "pick" ? pages : []}
    >
      <SheetFormScrollView>
        {!connected ? (
          <Text className="text-sm text-foreground-muted">
            {gt`T3 Code is not connected to that computer right now.`}
          </Text>
        ) : snapshot === null || config === null ? (
          <Text className="text-sm text-foreground-muted">{gt`Looking for computers…`}</Text>
        ) : step === "pick" ? (
          <PickComputers
            environmentId={environmentId}
            environmentLabel={environment}
            config={config}
            snapshot={snapshot}
            access={access}
            onPickAccess={pick}
            unchecked={unchecked}
            onToggle={(machine) => setUnchecked((current) => toggleComputer(current, machine))}
            wantsBothWays={wantsBothWays}
            onBothWaysChange={setWantsBothWays}
            onAsked={() => {
              setAskingMore(false);
              setUnchecked(new Set());
            }}
            onCancel={snapshot.asks.length > 0 ? () => setAskingMore(false) : close}
          />
        ) : (
          <CompareCodes
            environmentId={environmentId}
            environmentLabel={environment}
            snapshot={snapshot}
            onAskMore={() => setAskingMore(true)}
            onDone={close}
          />
        )}
      </SheetFormScrollView>
    </Sheet>
  );
}

function PickComputers(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly config: Pick<ServerConfig, "managedPolicy" | "settings">;
  readonly snapshot: LanSnapshot;
  readonly access: AuthMcpClientAccess;
  readonly onPickAccess: () => void;
  readonly unchecked: ReadonlySet<EnvironmentId>;
  readonly onToggle: (machine: LanMachine) => void;
  readonly wantsBothWays: boolean;
  readonly onBothWaysChange: (bothWays: boolean) => void;
  readonly onAsked: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { environmentId, environmentLabel: environment, config, snapshot, access } = props;
  const { unchecked } = props;
  const ask = useAtomCommand(lanEnvironment.ask, QUIET);
  const action = useLanAction<"ask">();
  const busy = action.running !== null;
  const mayAsk = useAtomValue(lanEnvironment.ask.permissionAtom(environmentId));
  const mayGiveBack = useAtomValue(
    lanEnvironment.ask.permissionAtom(environmentId, lanGiveBackCheck(access)),
  );
  const bothWays = props.wantsBothWays && mayGiveBack;
  const machines = unaskedMachines(snapshot);
  const input = lanAskInput({ machines, unchecked, access, bothWays });

  const send = async () => {
    if (input === null) return;
    if (await action.run("ask", () => ask({ environmentId, input }))) props.onAsked();
  };

  if (machines.length === 0) {
    return (
      <>
        <Text className="text-sm text-foreground-muted">
          {lanNothingFoundText({ config, snapshot, environment }, locale, m)}
        </Text>
        <Button label={gt`Cancel`} fullWidth onPress={props.onCancel} />
      </>
    );
  }
  return (
    <>
      <Text className="text-sm text-foreground-muted">
        {gt`${{ environment }} asks the computers you pick. Someone has to allow it on each one. This app only sends the request for ${{ environment }}.`}
      </Text>
      <SettingsSection title={gt`Computers`}>
        {machines.map((machine, index) => {
          const os = lanOsName(machine.os);
          return (
            <ListChoiceRow
              key={machine.id}
              multiple
              label={machine.label}
              {...(os === null ? {} : { description: os })}
              leading={<ComputerSymbol />}
              selected={!unchecked.has(machine.environmentId)}
              separated={index > 0}
              disabled={busy}
              onPress={() => props.onToggle(machine)}
            />
          );
        })}
      </SettingsSection>
      <SettingsSection separated footer={m(lanAccessText({ access, bothWays, environment }))}>
        <LanAccessRow
          label={gt`What agents on ${{ environment }} may do there`}
          access={access}
          disabled={busy}
          onPress={props.onPickAccess}
        />
        <SettingsSwitchRow
          label={gt`Both ways`}
          subtitle={m(lanBothWaysText(environment, mayGiveBack))}
          value={bothWays}
          disabled={busy || !mayGiveBack}
          onValueChange={props.onBothWaysChange}
        />
      </SettingsSection>
      <LanProblem text={action.problem} />
      <View className="gap-3">
        <Button
          label={m(askComputersLabel(input?.machineIds.length ?? 0))}
          tone="primary"
          fullWidth
          loading={busy}
          disabled={busy || !mayAsk || input === null}
          onPress={() => void send()}
        />
        <Button label={gt`Cancel`} fullWidth disabled={busy} onPress={props.onCancel} />
      </View>
    </>
  );
}

function CompareCodes(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly snapshot: LanSnapshot;
  readonly onAskMore: () => void;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { environmentId, environmentLabel: environment, snapshot } = props;
  const ask = useAtomCommand(lanEnvironment.ask, QUIET);
  const finish = useAtomCommand(lanEnvironment.finish, QUIET);
  const cancel = useAtomCommand(lanEnvironment.cancel, QUIET);
  const mayManage = useAtomValue(lanEnvironment.finish.permissionAtom(environmentId));
  // "finish", or the id of the ask a row works on.
  const action = useLanAction<string>();
  const busy = action.running !== null;
  const ended = openAsks(snapshot).length === 0;
  const unasked = unaskedMachines(snapshot).length;
  // Exactly the requests whose codes are on screen: one allowed after the tap was not compared.
  const finishable = finishableAskIds(snapshot);

  const connect = () => {
    if (!Arr.isReadonlyArrayNonEmpty(finishable)) return;
    void action.run("finish", () => finish({ environmentId, input: { askIds: finishable } }));
  };

  return (
    <>
      <Text className="text-sm text-foreground-muted">{lanAsksText(snapshot, locale, m)}</Text>
      <SettingsSection title={gt`Asked by ${{ environment }}`} separated>
        {snapshot.asks.map((entry) => (
          <AskRow
            key={entry.id}
            ask={entry}
            disabled={busy || !mayManage}
            onCancel={() =>
              void action.run(entry.id, () =>
                cancel({ environmentId, input: { askIds: [entry.id] } }),
              )
            }
            onAskAgain={() =>
              void action.run(entry.id, () =>
                ask({ environmentId, input: lanAskAgainInput(snapshot, entry) }),
              )
            }
          />
        ))}
      </SettingsSection>
      <LanProblem text={action.problem} />
      <View className="gap-3">
        {ended ? (
          <Button
            label={gt`Done`}
            tone="primary"
            fullWidth
            disabled={busy}
            onPress={props.onDone}
          />
        ) : (
          <Button
            label={m(codesMatchedLabel(finishable.length))}
            tone="primary"
            fullWidth
            loading={action.running === "finish"}
            disabled={busy || !mayManage || finishable.length === 0}
            onPress={connect}
          />
        )}
        {unasked === 0 ? null : (
          <Button
            label={m(askMoreComputersLabel(unasked))}
            fullWidth
            disabled={busy || !mayManage}
            onPress={props.onAskMore}
          />
        )}
      </View>
    </>
  );
}

const ASK_TONE_CLASS = {
  danger: "text-danger-foreground",
  success: "text-adaptive-emerald-700-300",
  muted: "text-foreground-muted",
} as const;

function AskRow(props: {
  readonly ask: LanAsk;
  readonly disabled: boolean;
  readonly onCancel: () => void;
  readonly onAskAgain: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { label } = props.ask;
  const { text, tone, code, action, warning } = lanAskRow(props.ask);
  return (
    <ListRowLayout
      leading={<ComputerSymbol />}
      label={label}
      meta={
        <>
          <Text
            textRole="footnote"
            accessibilityLiveRegion="polite"
            className={ASK_TONE_CLASS[tone]}
          >
            {m(text)}
          </Text>
          {warning === null ? null : (
            <Text textRole="footnote" className="text-warning-foreground">
              {m(warning)}
            </Text>
          )}
        </>
      }
      accessory={
        <View className="flex-row items-center gap-1">
          {code === null ? null : <LanCode code={code} />}
          {action === "cancel" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Cancel the request to ${{ computer: label }}`}
              accessibilityState={{ disabled: props.disabled }}
              disabled={props.disabled}
              onPress={props.onCancel}
              className="-mr-3 size-11 items-center justify-center active:opacity-60 disabled:opacity-40"
            >
              <SymbolView name="xmark" size={14} tintColorClassName="accent-icon-muted" />
            </Pressable>
          ) : null}
          {action === "askAgain" ? (
            <Button
              label={gt`Ask again`}
              accessibilityLabel={gt`Ask again: ${{ computer: label }}`}
              tone="text"
              size="compact"
              disabled={props.disabled}
              onPress={props.onAskAgain}
            />
          ) : null}
        </View>
      }
    />
  );
}

function ComputerSymbol() {
  return (
    <SymbolView
      name="desktopcomputer"
      size={20}
      tintColorClassName="accent-icon"
      type="monochrome"
    />
  );
}
