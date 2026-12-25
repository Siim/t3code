import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  allowLanRequest,
  LAN_AGENTS_ONLY_TEXT,
  LAN_ALLOW_DENIED_TEXT,
  lanAllowArmsAt,
  lanBackAccessText,
  lanReplacesText,
  lanRequestExpiryText,
  lanRequestKey,
  lanRequestOrigin,
  type PendingLanRequest,
  pendingLanRequests,
  shownLanRequest,
} from "@t3tools/client-runtime/lan-network";
import type { LanAnswerInput } from "@t3tools/contracts/lan";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import { Sheet } from "../../components/ui/Sheet";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { SheetIntro } from "../../components/ui/SheetIntro";
import { useDeadlinePassed, useNowMinuteMs } from "../../lib/clock";
import {
  closedLanRequestsAtom,
  closeLanRequest,
  followLanLinksAtom,
  lanEnvironment,
  lanRequestRowsAtom,
} from "../../state/lan";
import { useAtomCommand } from "../../state/use-atom-command";
import { createPresentationLayers } from "../layout/presentation-layers";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import { accessLabel } from "../threads/LinkRequestCard";
import { ConnectNetworkSheetHost } from "./ConnectNetworkSheet";
import { LanAccessRow, LanCode, LanProblem, useLanAccessPicker, useLanAction } from "./lanControls";

const useIsTopLanHost = createPresentationLayers();

/**
 * Opens "Connect network", and a sheet for each computer that asks to connect to an environment
 * this device may answer for. Sheets of their own, not routes: pushing a route closes a sheet that
 * is already open, and a request from another computer must not discard what someone is filling
 * in. Mounted at the app root and in each full-screen modal screen.
 */
export function LanSheetHost() {
  useAtomMount(followLanLinksAtom);
  return useIsTopLanHost() ? (
    <>
      <ConnectNetworkSheetHost />
      <LanRequestSheets />
    </>
  ) : null;
}

/** One sheet at a time. iOS drops a sheet that opens before the last one has finished leaving. */
function LanRequestSheets() {
  const rows = useAtomValue(lanRequestRowsAtom);
  const closed = useAtomValue(closedLanRequestsAtom);
  const nowMs = useNowMinuteMs(rows.length > 0);
  const [shown, setShown] = useState<{
    readonly pending: PendingLanRequest;
    readonly onScreen: boolean;
  } | null>(null);

  const shownKey = shown === null ? null : lanRequestKey(shown.pending);
  const next = shownLanRequest(pendingLanRequests(rows, nowMs), closed, shownKey);
  const live = next !== null && lanRequestKey(next) === shownKey ? next : null;
  if (shown === null && next !== null) setShown({ pending: next, onScreen: false });
  // A sheet that never came up never reports closing, and would hold back every later request.
  if (shown !== null && live === null && !shown.onScreen) setShown(null);
  if (shown === null || shownKey === null) return null;

  return (
    <LanRequestSheet
      key={shownKey}
      pending={live ?? shown.pending}
      open={live !== null}
      onShown={() => setShown({ pending: shown.pending, onScreen: true })}
      onAnswered={() => closeLanRequest(shownKey)}
      onClose={() => {
        // Still live means a person closed it. One that went away, such as while this device
        // reconnects, may open again when it is back.
        if (live !== null) closeLanRequest(shownKey);
        setShown(null);
      }}
    />
  );
}

/** Closing the sheet leaves the request waiting; only the buttons answer it. */
function LanRequestSheet(props: {
  readonly pending: PendingLanRequest;
  readonly open: boolean;
  readonly onShown: () => void;
  readonly onAnswered: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { environmentId, environmentLabel: environment, request } = props.pending;
  const computer = request.label;
  const { access, pages, pick } = useLanAccessPicker({
    title: gt`What agents on ${{ computer }} may do on ${{ environment }}`,
    initial: request.access,
    most: request.access,
  });
  const [bothWays, setBothWays] = useState(true);
  const [armsAt, setArmsAt] = useState(lanAllowArmsAt);
  const armed = useDeadlinePassed(armsAt);
  const now = toServerClock(environmentId, useNowMinuteMs());
  const answer = useAtomCommand(lanEnvironment.answer, {
    label: "answer local network request",
    reportFailure: false,
  });
  const action = useLanAction<LanAnswerInput["answer"]["type"]>();
  const allow = allowLanRequest(request, { access, bothWays });
  const mayAllow = useAtomValue(
    lanEnvironment.answer.permissionAtom(environmentId, { requestId: request.id, answer: allow }),
  );
  const respond = async (choice: LanAnswerInput["answer"]) => {
    const answered = await action.run(choice.type, () =>
      answer({ environmentId, input: { requestId: request.id, answer: choice } }),
    );
    if (answered) props.onAnswered();
  };
  const busy = action.running !== null;
  // Once answered, the buttons are still there while the sheet leaves.
  const mayAnswer = armed && !busy && props.open;
  const replaces = lanReplacesText(request);

  return (
    <Sheet
      title={gt`Connection request`}
      open={props.open}
      onShown={() => {
        // It may have waited for another sheet to leave.
        setArmsAt(lanAllowArmsAt());
        props.onShown();
      }}
      onClose={props.onClose}
      dismissDisabled={busy}
      fullHeight
      pages={pages}
    >
      <SheetFormScrollView>
        <SheetIntro
          title={gt`${{ computer }} wants to connect to ${{ environment }}`}
          description={gt`Allow only if ${{ computer }} shows this code.`}
        />
        <View className="items-center gap-2">
          <LanCode code={request.code} large />
          <Text textRole="footnote" className="text-center text-foreground-muted">
            {lanRequestOrigin(request)}
          </Text>
          <Text textRole="footnote" className="text-center text-foreground-muted">
            {m(lanRequestExpiryText(request, now))}
          </Text>
        </View>
        {replaces === null ? null : <Notice tone="warning" message={m(replaces)} />}
        <SettingsSection
          separated
          problem={mayAllow ? undefined : m(LAN_ALLOW_DENIED_TEXT)}
          {...(access === "full-access" ? {} : { footer: m(LAN_AGENTS_ONLY_TEXT) })}
        >
          <LanAccessRow
            label={gt`${{ computer }} can use ${{ environment }}`}
            access={access}
            disabled={busy}
            onPress={pick}
          />
          {request.backAccess === null ? null : (
            <SettingsSwitchRow
              label={gt`${{ environment }} can use ${{ computer }}`}
              subtitle={lanBackAccessText(request, (level) => accessLabel(level, m), locale, m)}
              value={bothWays}
              disabled={busy}
              onValueChange={setBothWays}
            />
          )}
        </SettingsSection>
        <LanProblem text={action.problem} />
        <View className="gap-3">
          <Button
            label={gt({ context: "verb, confirm button" })`Allow`}
            tone="primary"
            fullWidth
            loading={action.running === "allow"}
            disabled={!mayAnswer || !mayAllow}
            onPress={() => void respond(allow)}
          />
          <Button
            label={gt`Not now`}
            fullWidth
            loading={action.running === "decline"}
            disabled={!mayAnswer}
            onPress={() => void respond({ type: "decline" })}
          />
          <Button
            label={gt`Block ${{ computer }}`}
            accessibilityHint={gt`It cannot ask to connect until you unblock it in Settings.`}
            tone="danger"
            fullWidth
            loading={action.running === "block"}
            disabled={!mayAnswer}
            onPress={() => void respond({ type: "block" })}
          />
          <Text textRole="footnote" className="text-center text-foreground-muted">
            {gt`After you allow it, confirm the code on ${{ computer }} to finish.`}
          </Text>
        </View>
      </SheetFormScrollView>
    </Sheet>
  );
}
