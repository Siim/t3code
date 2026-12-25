import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  askableMachines,
  currentLanRequests,
  lanDisconnectQuestion,
  lanNearbyText,
  lanOsName,
  lanPeerText,
  lanRequestKey,
  lanRequestRow,
  lanVisibility,
  offersLanConnect,
} from "@t3tools/client-runtime/lan-network";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LanBlockedMachine, LanPeer, LanRequest } from "@t3tools/contracts/lan";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { Button, type ButtonProps } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useNowMinuteMs } from "../../lib/clock";
import {
  lanEnvironment,
  lanSnapshotAtom,
  openConnectNetwork,
  reviewLanRequest,
} from "../../state/lan";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import { accessLabel } from "../threads/LinkRequestCard";
import { useLanAction } from "./lanControls";

const QUIET = { reportFailure: false } as const;

/** Other computers on the network of an environment that can connect to them. */
export function LanNetworkSection(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly connected: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, environmentLabel: environment } = props;
  const config = useEnvironmentServerConfig(environmentId);
  const snapshot = useAtomValue(lanSnapshotAtom(environmentId));
  const mayManage = useAtomValue(lanEnvironment.forget.permissionAtom(environmentId));
  const mayChangeSetting = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId, {
      patch: { enableLanDiscovery: true },
    }),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "network visibility",
  });
  const forget = useAtomCommand(lanEnvironment.forget, QUIET);
  const unblock = useAtomCommand(lanEnvironment.unblock, QUIET);
  const answer = useAtomCommand(lanEnvironment.answer, QUIET);
  // Named by the computer it works on, so only that row shows progress.
  const action = useLanAction<EnvironmentId>();

  const now = toServerClock(environmentId, useNowMinuteMs((snapshot?.requests.length ?? 0) > 0));
  if (!props.connected || !offersLanConnect(config) || config === null || snapshot === null) {
    return null;
  }

  const { on, denial, problem } = lanVisibility({ config, snapshot, environment }, m);
  const busy = action.running !== null;
  const nearbyText = lanNearbyText(snapshot);

  const confirmDisconnect = (peer: LanPeer) => {
    const { title, message } = lanDisconnectQuestion(environment, peer.label);
    void Dialog.confirm({
      title: m(title),
      message: m(message),
      confirmText: gt`Disconnect`,
      destructive: true,
      onConfirm: () =>
        void action.run(peer.environmentId, () =>
          forget({ environmentId, input: { environmentId: peer.environmentId } }),
        ),
    });
  };
  const takeBack = (request: LanRequest) =>
    void action.run(request.environmentId, () =>
      answer({
        environmentId,
        input: { requestId: request.id, answer: { type: "decline" } },
      }),
    );
  const allowAgain = (machine: LanBlockedMachine) =>
    void action.run(machine.environmentId, () =>
      unblock({ environmentId, input: { environmentId: machine.environmentId } }),
    );

  return (
    <>
      <SettingsSection
        title={gt`On your network`}
        problem={action.problem}
        {...(problem === undefined ? {} : { footer: problem })}
      >
        {currentLanRequests(snapshot, now).map((request) => {
          const { title, description, action: answerWith } = lanRequestRow(request, now, m);
          return (
            <ListRowLayout
              key={request.id}
              icon="desktopcomputer"
              label={title}
              description={description}
              accessory={
                !mayManage ? undefined : answerWith === "review" ? (
                  <RowButton
                    label={gt({
                      context: "button, look at a device before deciding about it",
                    })`Review`}
                    accessibilityLabel={gt`Review the request from ${{ computer: request.label }}`}
                    onPress={() => reviewLanRequest(lanRequestKey({ environmentId, request }))}
                  />
                ) : (
                  <RowButton
                    label={gt`Cancel`}
                    accessibilityLabel={gt`Stop allowing ${{ computer: request.label }}`}
                    loading={action.running === request.environmentId}
                    disabled={busy}
                    onPress={() => takeBack(request)}
                  />
                )
              }
            />
          );
        })}
        {snapshot.peers.map((peer) => (
          <ListRowLayout
            key={peer.environmentId}
            icon="desktopcomputer"
            label={peer.label}
            description={lanPeerText(peer, environment, (level) => accessLabel(level, m), m)}
            accessory={
              mayManage ? (
                <RowButton
                  label={gt`Disconnect`}
                  accessibilityLabel={gt`Disconnect ${{ computer: peer.label }}`}
                  tone="danger"
                  loading={action.running === peer.environmentId}
                  disabled={busy}
                  onPress={() => confirmDisconnect(peer)}
                />
              ) : undefined
            }
          />
        ))}
        {askableMachines(snapshot).map((machine) => {
          const os = lanOsName(machine.os);
          return (
            <ListRowLayout
              key={machine.id}
              icon="desktopcomputer"
              label={machine.label}
              {...(os === null ? {} : { detail: os })}
            />
          );
        })}
        {nearbyText === null || !mayManage ? null : (
          <ListActionRow
            icon="wifi"
            label={gt`Connect network`}
            description={m(nearbyText)}
            onPress={() => openConnectNetwork(environmentId)}
          />
        )}
        <SettingsSwitchRow
          label={gt`Visible on your network`}
          subtitle={
            denial ??
            gt`Computers on the same network can find ${{ environment }} and ask to connect.`
          }
          value={on}
          disabled={!mayChangeSetting || denial !== undefined}
          onValueChange={(enableLanDiscovery) =>
            void updateSettings({ environmentId, input: { patch: { enableLanDiscovery } } })
          }
        />
      </SettingsSection>
      {snapshot.blocked.length === 0 ? null : (
        <SettingsSection title={gt`Blocked computers`}>
          {snapshot.blocked.map((machine) => (
            <ListRowLayout
              key={machine.environmentId}
              label={machine.label}
              accessory={
                mayManage ? (
                  <RowButton
                    label={gt`Unblock`}
                    accessibilityLabel={gt`Unblock ${{ computer: machine.label }}`}
                    loading={action.running === machine.environmentId}
                    disabled={busy}
                    onPress={() => allowAgain(machine)}
                  />
                ) : undefined
              }
            />
          ))}
        </SettingsSection>
      )}
    </>
  );
}

/** The wrapper centers it in its row; a Button aligns itself to the start. */
function RowButton(props: ButtonProps) {
  return (
    <View>
      <Button tone="text" size="compact" {...props} />
    </View>
  );
}
