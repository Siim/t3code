import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  askableMachines,
  currentLanRequests,
  lanDisconnectQuestion,
  lanNearbyText,
  lanOsName,
  lanPeerText,
  lanRequestRow,
  lanVisibility,
  offersLanConnect,
} from "@t3tools/client-runtime/lan-network";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthAccessReadScope, AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LanPeer, LanRequest } from "@t3tools/contracts/lan";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { lanEnvironment, lanFailureText, useLanSnapshot } from "../../state/lan.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { alert, confirmAlert } from "../../ui/uikit.ts";
import { reviewLanRequest } from "../connection/LanRequestCoordinator.tsx";
import { accessLabel } from "../thread/LinkRequestCard.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { ActionRow, ToggleRow } from "./controls.tsx";
import { MatrixListRow } from "./EnvironmentMatrix.tsx";

/** Computers on this environment's local network: connected, found, asking, and blocked. */
export function NetworkSections(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const canRead = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const canWrite = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const config = presentation?.serverConfig ?? null;
  const offered =
    presentation?.connection.phase === "connected" && offersLanConnect(config) && canRead;
  const snapshot = useLanSnapshot(offered ? environmentId : null);
  const now = toServerClock(environmentId, useNowMinuteMs());
  const [ending, setEnding] = useState<EnvironmentId | null>(null);
  if (!offered || presentation === null || config === null) return null;

  const label = presentation.entry.target.label;
  const { on, denial, problem } = lanVisibility({ config, snapshot, environment: label }, m);
  const requests = snapshot === null ? [] : currentLanRequests(snapshot, now);
  const machines = snapshot === null ? [] : askableMachines(snapshot);
  const nearbyText = snapshot === null ? null : lanNearbyText(snapshot);
  const blocked = snapshot?.blocked ?? [];

  const disconnect = async (peer: LanPeer) => {
    const { title, message } = lanDisconnectQuestion(label, peer.label);
    const confirmed = await confirmAlert({
      title: m(title),
      message: m(message),
      confirmTitle: m(msg("Disconnect")),
      destructive: true,
    });
    if (!confirmed) return;
    setEnding(peer.environmentId);
    const failure = lanFailureText(
      await runAtomCommand(
        appAtomRegistry,
        lanEnvironment.forget,
        { environmentId, input: { environmentId: peer.environmentId } },
        { reportFailure: false },
      ),
    );
    setEnding(null);
    if (failure !== null) alert(mNow(msg("Could not disconnect")), failure);
  };
  const takeBack = async (request: LanRequest) => {
    setEnding(request.environmentId);
    const failure = lanFailureText(
      await runAtomCommand(
        appAtomRegistry,
        lanEnvironment.answer,
        { environmentId, input: { requestId: request.id, answer: { type: "decline" } } },
        { reportFailure: false },
      ),
    );
    setEnding(null);
    if (failure !== null) alert(mNow(msg("Could not cancel the request")), failure);
  };
  const unblock = async (blockedId: EnvironmentId) => {
    const failure = lanFailureText(
      await runAtomCommand(
        appAtomRegistry,
        lanEnvironment.unblock,
        { environmentId, input: { environmentId: blockedId } },
        { reportFailure: false },
      ),
    );
    if (failure !== null) alert(mNow(msg("Could not unblock")), failure);
  };

  return (
    <>
      <GroupedSection
        title={m(msg("On your network"))}
        separated
        {...(problem === undefined ? {} : { footer: problem })}
      >
        {requests.map((request) => {
          const { title, description, action } = lanRequestRow(request, now, m);
          return (
            <MatrixListRow
              key={`request:${request.id}`}
              title={title}
              note={{ tone: action === "review" ? "warning" : "muted", text: description }}
              disabled={ending === request.environmentId}
              {...(!canWrite
                ? {}
                : action === "review"
                  ? {
                      action: m(
                        msg({
                          context: "button, look at a device before deciding about it",
                        })`Review`,
                      ),
                      onPress: () => reviewLanRequest({ environmentId, request }),
                    }
                  : { action: m(msg("Cancel")), onPress: () => void takeBack(request) })}
            />
          );
        })}
        {snapshot?.peers.map((peer) => (
          <MatrixListRow
            key={`peer:${peer.environmentId}`}
            title={peer.label}
            note={{
              tone: "muted",
              text: lanPeerText(peer, label, (level) => accessLabel(level, m), m),
            }}
            disabled={ending === peer.environmentId}
            {...(canWrite
              ? {
                  action: m(msg("Disconnect")),
                  actionTone: "danger" as const,
                  onPress: () => void disconnect(peer),
                }
              : {})}
          />
        ))}
        {machines.map((machine) => {
          const os = lanOsName(machine.os);
          return (
            <MatrixListRow
              key={`machine:${machine.id}`}
              title={machine.label}
              {...(os === null ? {} : { value: os })}
            />
          );
        })}
        {nearbyText === null || !canWrite ? null : (
          <ActionRow
            icon="link"
            title={m(msg("Connect network"))}
            line={m(nearbyText)}
            onPress={() => navigation.push("ConnectNetwork", { environmentId })}
          />
        )}
        <ToggleRow
          title={m(msg("Visible on your network"))}
          description={
            denial ??
            m(
              msg`Computers on the same network can find ${{ environment: label }} and ask to connect.`,
            )
          }
          value={on}
          disabled={denial !== undefined || !canWrite}
          onChange={(enableLanDiscovery) =>
            void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
              environmentId,
              input: { patch: { enableLanDiscovery } },
            })
          }
        />
      </GroupedSection>
      {blocked.length === 0 ? null : (
        <GroupedSection title={m(msg("Blocked computers"))} separated>
          {blocked.map((computer) => (
            <MatrixListRow
              key={computer.environmentId}
              title={computer.label}
              {...(canWrite
                ? {
                    action: m(msg("Unblock")),
                    onPress: () => void unblock(computer.environmentId),
                  }
                : {})}
            />
          ))}
        </GroupedSection>
      )}
    </>
  );
}
