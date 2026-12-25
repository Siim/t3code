import {
  askableMachines,
  currentLanRequests,
  formatComputerNames,
  lanDisconnectQuestion,
  lanNearbyText,
  lanPeerStatusText,
  lanPeerText,
  lanRequestRow,
  lanVisibility,
  openAsks,
} from "@t3tools/client-runtime/lan-network";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LanBlockedMachine, LanPeer, LanRequest, LanSnapshot } from "@t3tools/contracts/lan";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useLocale, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { environmentCatalog } from "../../connection/catalog";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import type { EnvironmentPresentation } from "../../state/environments";
import {
  hasUnsentDrafts,
  lanEnvironment,
  openConnectNetwork,
  sameComputerEnvironmentIdAtom,
  useAdoptedLanPeers,
  useLanSnapshot,
} from "../../state/lan";
import { canAddLanPeer, lanDisconnectLoss } from "../../state/lanPeers.logic";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import { accessConfig } from "../auth/ConnectAgentSurface";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { useSearchableSetting } from "../settings/settingsSearch";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { lanCallWorked } from "./lanFailureToast";
import { reviewLanRequest, useLanEnvironments, useServerMinute } from "./lanRequests";
import { useAddLanPeer } from "./useAddLanPeer";

/** The computers around one connected environment: who asks, who is connected, who was found. */
export function LanNetworkSettings() {
  const environments = useLanEnvironments();
  const thisComputer = useAtomValue(sameComputerEnvironmentIdAtom);
  const [chosen, setChosen] = useState<EnvironmentId | null>(null);
  const environment =
    [chosen, thisComputer]
      .map((id) => environments.find(({ environmentId }) => environmentId === id))
      .find((found) => found !== undefined) ?? environments[0];
  return environment === undefined ? null : (
    <LanNetworkSection
      key={environment.environmentId}
      environment={environment}
      picker={
        environments.length > 1 ? (
          <ComputerSelect environments={environments} selected={environment} onSelect={setChosen} />
        ) : null
      }
    />
  );
}

function ComputerSelect({
  environments,
  selected,
  onSelect,
}: {
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly selected: EnvironmentPresentation;
  readonly onSelect: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  return (
    <Select
      value={selected.environmentId}
      onValueChange={(next) => {
        if (next !== null) onSelect(next);
      }}
    >
      <SelectTrigger size="xs" variant="ghost" aria-label={gt`Computer`}>
        <SelectValue>
          <bdi>{selected.label}</bdi>
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="start" alignItemWithTrigger={false}>
        {environments.map(({ environmentId, label }) => (
          <SelectItem key={environmentId} value={environmentId} hideIndicator>
            <bdi>{label}</bdi>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function LanNetworkSection({
  environment,
  picker,
}: {
  readonly environment: EnvironmentPresentation;
  /** Names the computer when there are several, and changes it. */
  readonly picker: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, label, serverConfig } = environment;
  const search = useSearchableSetting()("lan-network");
  const canWrite = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const snapshot = useLanSnapshot(environmentId);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const visibility =
    serverConfig === null
      ? null
      : lanVisibility({ config: serverConfig, snapshot, environment: label }, m);
  return (
    <SettingsSection
      id={search.id}
      title={search.title}
      titleAction={picker}
      headerAction={
        canWrite ? (
          <Button size="xs" onClick={() => openConnectNetwork(environmentId)}>
            {gt`Connect network`}
          </Button>
        ) : null
      }
    >
      {snapshot === null ? null : (
        <LanComputers
          environmentId={environmentId}
          environment={label}
          snapshot={snapshot}
          canWrite={canWrite}
        />
      )}
      <SettingsRow
        title={gt`Visible on your network`}
        description={gt`Computers running T3 Code on the same network can find each other and ask to connect. Nothing connects until someone allows it.`}
        status={visibility?.problem}
        managed={visibility?.denial}
        control={
          <Switch
            checked={visibility?.on === true}
            disabled={!canWrite}
            aria-label={gt`Visible on your network`}
            onCheckedChange={(enabled) => void updateSettings({ enableLanDiscovery: enabled })}
          />
        }
      />
    </SettingsSection>
  );
}

function LanComputers({
  environmentId,
  environment,
  snapshot,
  canWrite,
}: {
  readonly environmentId: EnvironmentId;
  readonly environment: string;
  readonly snapshot: LanSnapshot;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const now = useServerMinute(environmentId);
  // With requests under way this names the computers asked, else those that can be.
  const asked = openAsks(snapshot);
  const nearby = asked.length > 0 ? asked : askableMachines(snapshot);
  const nearbyText = nearby.length > 0 ? lanNearbyText(snapshot) : null;
  const row = { environmentId, environment, canWrite };
  return (
    <>
      {currentLanRequests(snapshot, now).map((request) => (
        <RequestRow key={request.id} {...row} request={request} now={now} />
      ))}
      {snapshot.peers.map((peer) => (
        <PeerRow key={peer.environmentId} {...row} peer={peer} />
      ))}
      {nearbyText === null ? null : (
        <SettingsRow
          title={m(nearbyText)}
          description={formatComputerNames(
            nearby.map((machine) => machine.label),
            locale,
            m,
          )}
          control={
            canWrite ? (
              <Button size="xs" variant="outline" onClick={() => openConnectNetwork(environmentId)}>
                {asked.length > 0
                  ? gt({ context: "button, shows requests that were sent" })`Show`
                  : gt({ context: "verb, connects computers on the network" })`Connect`}
              </Button>
            ) : undefined
          }
        />
      )}
      {snapshot.blocked.map((machine) => (
        <BlockedRow key={machine.environmentId} {...row} machine={machine} />
      ))}
    </>
  );
}

interface RowProps {
  readonly environmentId: EnvironmentId;
  readonly environment: string;
  readonly canWrite: boolean;
}

function RequestRow({
  environmentId,
  canWrite,
  request,
  now,
}: RowProps & { readonly request: LanRequest; readonly now: number }) {
  const gt = useGT();
  const computer = request.label;
  const { title, description, action } = lanRequestRow(request, now, useMessages());
  const answer = useAtomCommand(lanEnvironment.answer, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const takeBack = async () => {
    setBusy(true);
    const result = await answer({
      environmentId,
      input: { requestId: request.id, answer: { type: "decline" } },
    });
    setBusy(false);
    await lanCallWorked(result, gt`Could not cancel the request from ${{ computer }}`);
  };
  return (
    <SettingsRow
      title={action === "review" ? title : <bdi>{title}</bdi>}
      description={description}
      control={
        !canWrite ? undefined : action === "review" ? (
          <Button size="xs" onClick={() => reviewLanRequest({ environmentId, request })}>
            {gt({ context: "verb, opens a computer's request to connect" })`Review`}
          </Button>
        ) : (
          <Button size="xs" variant="outline" disabled={busy} onClick={() => void takeBack()}>
            {gt`Cancel`}
          </Button>
        )
      }
    />
  );
}

function PeerRow({
  environmentId,
  environment,
  canWrite,
  peer,
}: RowProps & { readonly peer: LanPeer }) {
  const gt = useGT();
  const m = useMessages();
  const forget = useAtomCommand(lanEnvironment.forget, { reportFailure: false });
  const { mayPair, add } = useAddLanPeer(environmentId);
  const entry = useAtomValue(environmentCatalog.catalogValueAtom, ({ entries }) =>
    entries.get(peer.environmentId),
  );
  const known = useAdoptedLanPeers()[environmentId]?.[peer.environmentId];
  // Its loopback address leads there only from the computer that is connected to it.
  const isThisComputer = useAtomValue(sameComputerEnvironmentIdAtom) === environmentId;
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const computer = peer.label;
  const addToApp = async () => {
    setAdding(true);
    const added = await add(peer);
    setAdding(false);
    toastManager.add(
      added
        ? { type: "success", title: gt`Added ${{ computer }} to this app` }
        : {
            type: "error",
            title: gt`Could not add ${{ computer }} to this app`,
            description: gt`Check that T3 Code is running there, then try again.`,
          },
    );
  };
  const lossText = () => {
    const loss = isThisComputer
      ? lanDisconnectLoss({ entry, known, hasUnsentDrafts: hasUnsentDrafts(peer.environmentId) })
      : "none";
    if (loss === "none") return "";
    return loss === "removed"
      ? gt`${{ computer }} is also removed from this app, with the copies of its threads saved here. Nothing is deleted on ${{ computer }}.`
      : gt`You have unsent drafts for ${{ computer }}, so it stays in this app. You cannot send them until you connect again.`;
  };
  const disconnect = async () => {
    const { title, message } = lanDisconnectQuestion(environment, computer);
    const confirmed = await requestConfirmDialog(
      `${m(title)}\n${[m(message), lossText()].filter(Boolean).join(" ")}`,
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    setBusy(true);
    const result = await forget({ environmentId, input: { environmentId: peer.environmentId } });
    setBusy(false);
    await lanCallWorked(result, gt`Could not disconnect ${{ computer }}`);
  };
  return (
    <SettingsRow
      title={
        <span className="flex items-center gap-1.5">
          <ConnectionStatusDot
            tooltipText={m(lanPeerStatusText(peer))}
            dotClassName={peer.reachable ? "bg-success" : "bg-muted-foreground/30"}
            pingClassName={null}
          />
          <span dir={textDirection(computer)}>{computer}</span>
        </span>
      }
      description={lanPeerText(peer, environment, (level) => m(accessConfig[level].label), m)}
      control={
        <div className="flex items-center gap-2">
          {isThisComputer && mayPair && canAddLanPeer(peer, entry, known) ? (
            <Button
              size="xs"
              variant="outline"
              disabled={busy || adding}
              onClick={() => void addToApp()}
            >
              {adding ? gt`Adding…` : gt`Add to this app`}
            </Button>
          ) : null}
          {canWrite ? (
            <Button
              size="xs"
              variant="destructive-outline"
              disabled={busy || adding}
              onClick={() => void disconnect()}
            >
              {busy ? gt`Disconnecting…` : gt`Disconnect`}
            </Button>
          ) : null}
        </div>
      }
    />
  );
}

function BlockedRow({
  environmentId,
  canWrite,
  machine,
}: RowProps & { readonly machine: LanBlockedMachine }) {
  const gt = useGT();
  const unblock = useAtomCommand(lanEnvironment.unblock, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const computer = machine.label;
  const allowAsking = async () => {
    setBusy(true);
    const result = await unblock({
      environmentId,
      input: { environmentId: machine.environmentId },
    });
    setBusy(false);
    await lanCallWorked(result, gt`Could not unblock ${{ computer }}`);
  };
  return (
    <SettingsRow
      title={<bdi>{computer}</bdi>}
      description={gt`Blocked. It cannot ask to connect.`}
      control={
        canWrite ? (
          <Button size="xs" variant="outline" disabled={busy} onClick={() => void allowAsking()}>
            {gt`Unblock`}
          </Button>
        ) : undefined
      }
    />
  );
}
