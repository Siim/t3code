import { useAtomValue } from "@effect/atom-react";
import {
  askComputersLabel,
  askMoreComputersLabel,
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
  offersLanConnect,
  openAsks,
  toggleComputer,
  unaskedMachines,
} from "@t3tools/client-runtime/lan-network";
import { type AtomCommandResult, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LanAsk, LanAskInput, LanMachine, LanSnapshot } from "@t3tools/contracts/lan";
import type { ServerConfig } from "@t3tools/contracts/server";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import {
  clearEndedLanAsks,
  lanEnvironment,
  lanFailureText,
  useLanSnapshot,
} from "../../state/lan.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { LanAccessRow } from "../connection/LanAccessRow.tsx";
import { LanCode } from "../connection/LanCode.tsx";
import { ChoiceRow, Note, SheetSettingsPage, ToggleRow } from "./controls.tsx";

const quiet = { reportFailure: false } as const;

/** Asks the computers on an environment's network to connect to it, then confirms their codes. */
export function ConnectNetworkScreen() {
  const m = useMessages();
  const navigation = useNavigation();
  const { environmentId } = useRoute().params as SettingsRoutes["ConnectNetwork"];
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const label = presentation?.entry.target.label ?? "";
  const config = presentation?.serverConfig ?? null;
  const offered = presentation?.connection.phase === "connected" && offersLanConnect(config);
  const snapshot = useLanSnapshot(offered ? environmentId : null);
  const [askingMore, setAskingMore] = useState(false);
  // Held here because the form unmounts whenever the connection drops for a moment.
  const [unchecked, setUnchecked] = useState<ReadonlySet<EnvironmentId>>(new Set<EnvironmentId>());
  const [access, setAccess] = useState(LAN_ASK_DEFAULTS.access);
  const [wantsBothWays, setWantsBothWays] = useState(LAN_ASK_DEFAULTS.bothWays);
  useEffect(
    () => navigation.addListener("beforeRemove", () => clearEndedLanAsks(environmentId)),
    [navigation, environmentId],
  );

  if (!offered || config === null || snapshot === null) {
    return (
      <SheetSettingsPage>
        <Note>
          {offered
            ? m(msg("Looking for computers…"))
            : m(msg("T3 Code is not connected to that computer right now."))}
        </Note>
      </SheetSettingsPage>
    );
  }
  return lanConnectStep(snapshot, askingMore) === "compare" ? (
    <SentRequests
      environmentId={environmentId}
      label={label}
      snapshot={snapshot}
      onAskMore={() => setAskingMore(true)}
    />
  ) : (
    <PickComputers
      environmentId={environmentId}
      label={label}
      config={config}
      snapshot={snapshot}
      unchecked={unchecked}
      onToggle={(machine) => setUnchecked((current) => toggleComputer(current, machine))}
      access={access}
      onAccessChange={setAccess}
      wantsBothWays={wantsBothWays}
      onBothWaysChange={setWantsBothWays}
      onAsked={() => {
        setAskingMore(false);
        setUnchecked(new Set());
      }}
      onFollow={() => setAskingMore(false)}
    />
  );
}

function PickComputers(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly config: Pick<ServerConfig, "managedPolicy" | "settings">;
  readonly snapshot: LanSnapshot;
  readonly unchecked: ReadonlySet<EnvironmentId>;
  readonly onToggle: (machine: LanMachine) => void;
  readonly access: AuthMcpClientAccess;
  readonly onAccessChange: (access: AuthMcpClientAccess) => void;
  readonly wantsBothWays: boolean;
  readonly onBothWaysChange: (bothWays: boolean) => void;
  readonly onAsked: () => void;
  readonly onFollow: () => void;
}) {
  const m = useMessages();
  const locale = useLocale();
  const { environmentId, label, config, snapshot, unchecked, access } = props;
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mayAsk = useAtomValue(lanEnvironment.ask.permissionAtom(environmentId));
  const mayGiveBack = useAtomValue(
    lanEnvironment.ask.permissionAtom(environmentId, lanGiveBackCheck(access)),
  );
  const bothWays = props.wantsBothWays && mayGiveBack;
  const machines = unaskedMachines(snapshot);
  const input = lanAskInput({ machines, unchecked, access, bothWays });

  const ask = async (asked: LanAskInput) => {
    setAsking(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      lanEnvironment.ask,
      { environmentId, input: asked },
      quiet,
    );
    setAsking(false);
    setError(lanFailureText(result));
    if (result._tag === "Success") props.onAsked();
  };

  if (machines.length === 0) {
    return (
      <SheetSettingsPage>
        <Note>{lanNothingFoundText({ config, snapshot, environment: label }, locale, m)}</Note>
      </SheetSettingsPage>
    );
  }
  return (
    <SheetSettingsPage>
      <Note>
        {m(
          msg`${{ environment: label }} asks the computers you pick. Someone has to allow it on each one. This app only sends the request for ${{ environment: label }}.`,
        )}
      </Note>
      <GroupedSection title={m(msg("Computers"))} separated>
        {machines.map((machine) => {
          const os = lanOsName(machine.os);
          return (
            <ChoiceRow
              key={machine.id}
              icon="desktopcomputer"
              title={machine.label}
              {...(os === null ? {} : { description: os })}
              selected={!unchecked.has(machine.environmentId)}
              disabled={asking}
              onPress={() => props.onToggle(machine)}
            />
          );
        })}
      </GroupedSection>
      <GroupedSection separated footer={m(lanAccessText({ access, bothWays, environment: label }))}>
        <LanAccessRow
          title={m(msg`What agents on ${{ environment: label }} may do there`)}
          access={access}
          most="full-access"
          disabled={asking}
          onChange={props.onAccessChange}
        />
        <ToggleRow
          title={m(msg("Both ways"))}
          description={m(lanBothWaysText(label, mayGiveBack))}
          value={bothWays}
          disabled={asking || !mayGiveBack}
          onChange={props.onBothWaysChange}
        />
      </GroupedSection>
      {error === null ? null : <Note tone="danger">{error}</Note>}
      <View layout={{ gap: 8 }}>
        <Button
          label={asking ? m(msg("Asking…")) : m(askComputersLabel(input?.machineIds.length ?? 0))}
          tone="primary"
          fullWidth
          disabled={asking || !mayAsk || input === null}
          onPress={() => {
            if (input !== null) void ask(input);
          }}
        />
        {snapshot.asks.length === 0 ? null : (
          <Button
            label={m(msg("Show sent requests"))}
            tone="secondary"
            fullWidth
            disabled={asking}
            onPress={props.onFollow}
          />
        )}
      </View>
    </SheetSettingsPage>
  );
}

function SentRequests(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly snapshot: LanSnapshot;
  readonly onAskMore: () => void;
}) {
  const m = useMessages();
  const locale = useLocale();
  const navigation = useNavigation();
  const { environmentId, label, snapshot } = props;
  const mayManage = useAtomValue(lanEnvironment.finish.permissionAtom(environmentId));
  const [running, setRunning] = useState<"finish" | "row" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Exactly the asks whose codes are on screen: one allowed after the tap was not compared.
  const finishable = finishableAskIds(snapshot);
  const [first, ...rest] = finishable;
  const done = openAsks(snapshot).length === 0;
  const unasked = unaskedMachines(snapshot).length;
  const busy = running !== null;

  const run = async (
    name: "finish" | "row",
    command: Promise<AtomCommandResult<unknown, unknown>>,
  ) => {
    setRunning(name);
    setError(null);
    const result = await command;
    setRunning(null);
    setError(lanFailureText(result));
  };
  const finish = (askIds: readonly [string, ...string[]]) =>
    run(
      "finish",
      runAtomCommand(
        appAtomRegistry,
        lanEnvironment.finish,
        { environmentId, input: { askIds } },
        quiet,
      ),
    );
  const cancel = (ask: LanAsk) =>
    run(
      "row",
      runAtomCommand(
        appAtomRegistry,
        lanEnvironment.cancel,
        { environmentId, input: { askIds: [ask.id] } },
        quiet,
      ),
    );
  const askAgain = (ask: LanAsk) =>
    run(
      "row",
      runAtomCommand(
        appAtomRegistry,
        lanEnvironment.ask,
        { environmentId, input: lanAskAgainInput(snapshot, ask) },
        quiet,
      ),
    );

  return (
    <SheetSettingsPage>
      <Note>{lanAsksText(snapshot, locale, m)}</Note>
      <GroupedSection
        title={m(msg`Asked by ${{ environment: label }}`)}
        separated
        problem={error ?? undefined}
      >
        {snapshot.asks.map((ask) => (
          <AskRow
            key={ask.id}
            ask={ask}
            disabled={busy || !mayManage}
            onCancel={() => void cancel(ask)}
            onAskAgain={() => void askAgain(ask)}
          />
        ))}
      </GroupedSection>
      <View layout={{ gap: 8 }}>
        {done ? (
          <Button
            label={m(msg("Done"))}
            tone="primary"
            fullWidth
            disabled={busy}
            onPress={() => navigation.goBack()}
          />
        ) : (
          <Button
            label={
              running === "finish" ? m(msg("Connecting…")) : m(codesMatchedLabel(finishable.length))
            }
            tone="primary"
            fullWidth
            disabled={busy || !mayManage || first === undefined}
            onPress={() => {
              if (first !== undefined) void finish([first, ...rest]);
            }}
          />
        )}
        {unasked === 0 ? null : (
          <Button
            label={m(askMoreComputersLabel(unasked))}
            tone="secondary"
            fullWidth
            disabled={busy || !mayManage}
            onPress={props.onAskMore}
          />
        )}
      </View>
    </SheetSettingsPage>
  );
}

function AskRow(props: {
  readonly ask: LanAsk;
  readonly disabled: boolean;
  readonly onCancel: () => void;
  readonly onAskAgain: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { ask, disabled } = props;
  const { text, tone, code, action, warning } = lanAskRow(ask);
  const toneColor = { danger: theme.danger, success: theme.online, muted: theme.muted }[tone];
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 56,
        paddingLeft: 18,
        paddingRight: action === "cancel" ? 6 : 18,
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={17} color={theme.foreground} numberOfLines={1}>
          {ask.label}
        </Text>
        <Text fontSize={14} color={toneColor} numberOfLines={0}>
          {m(text)}
        </Text>
        {warning === null ? null : (
          <Text fontSize={14} color={theme.warning} numberOfLines={0}>
            {m(warning)}
          </Text>
        )}
      </View>
      {code === null ? null : <LanCode code={code} fontSize={20} />}
      {action === "cancel" ? (
        <Pressable
          disabled={disabled}
          onPress={props.onCancel}
          accessibilityTitle={m(msg`Cancel the request to ${{ computer: ask.label }}`)}
          layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="xmark" size={15} color={disabled ? theme.tertiary : theme.muted} />
        </Pressable>
      ) : null}
      {action === "askAgain" ? (
        <Pressable
          disabled={disabled}
          onPress={props.onAskAgain}
          accessibilityTitle={m(msg`Ask again: ${{ computer: ask.label }}`)}
          layout={{ minHeight: 44, justifyContent: "center" }}
        >
          <Text fontSize={16} color={disabled ? theme.tertiary : theme.primaryText}>
            {m(msg("Ask again"))}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
