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
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { LanAnswerInput } from "@t3tools/contracts/lan";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useLayoutEffect, useState } from "react";
import { createStackNavigator, NavigationContainer } from "nitro-ui-navigation";
import { Text, useRootContext, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { PresentedGroup } from "../../navigation/createSheetStackNavigator.tsx";
import {
  followLanLinksAtom,
  lanEnvironment,
  lanFailureText,
  lanRequestRowsAtom,
} from "../../state/lan.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useDeadlinePassed } from "../../state/threadList.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Note, SheetSettingsPage, ToggleRow } from "../settings/controls.tsx";
import { accessLabel } from "../thread/LinkRequestCard.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { LanAccessRow } from "./LanAccessRow.tsx";
import { LanCode } from "./LanCode.tsx";

const Stack = createStackNavigator<{ LanRequest: undefined }>();

/** Requests answered here, or closed without an answer. */
const putAsideAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:lan-requests-put-aside"),
);

/** Shows a request again after its sheet was closed without an answer. */
export function reviewLanRequest(
  pending: Pick<PendingLanRequest, "environmentId" | "request">,
): void {
  const key = lanRequestKey(pending);
  appAtomRegistry.update(
    putAsideAtom,
    (aside) => new Set([...aside].filter((entry) => entry !== key)),
  );
}

/**
 * Asks about computers that want to connect to one this phone manages, one at a time. Closing the
 * sheet answers nothing: the request stays on the environment's page until it is answered there,
 * on another device, or runs out.
 */
export function LanRequestCoordinator() {
  useAtomMount(followLanLinksAtom);
  const m = useMessages();
  const pending = pendingLanRequests(useAtomValue(lanRequestRowsAtom), useNowMinuteMs());
  const aside = useAtomValue(putAsideAtom);
  const [currentKey, setCurrentKey] = useState<string | null>(null);
  const shown = shownLanRequest(pending, aside, currentKey);
  const shownKey = shown === null ? null : lanRequestKey(shown);
  if (shownKey !== currentKey) setCurrentKey(shownKey);
  if (shown === null || shownKey === null) return null;

  const close = () =>
    appAtomRegistry.update(putAsideAtom, (entries) => new Set(entries).add(shownKey));
  return (
    <PresentedGroup key={shownKey} presentation="formSheet" detents={[0.75, 1]} onDismiss={close}>
      <NavigationContainer>
        <Stack.Navigator initialRouteName="LanRequest">
          <Stack.Screen name="LanRequest" options={{ title: m(msg("Connection request")) }}>
            {() => <LanRequestSheet pending={shown} onAnswered={close} />}
          </Stack.Screen>
        </Stack.Navigator>
      </NavigationContainer>
    </PresentedGroup>
  );
}

/**
 * Whether the sheet has been up long enough to answer. The delay starts anew once the sheet gets
 * its size: until then it may wait for the last one to leave.
 */
function useArmed(): boolean {
  const root = useRootContext();
  const [armsAt, setArmsAt] = useState(lanAllowArmsAt);
  useLayoutEffect(() => {
    let sized = false;
    const sizing = root.addOnSizeChangedListener(() => {
      if (sized) return;
      sized = true;
      setArmsAt(lanAllowArmsAt());
    });
    return () => sizing.remove();
  }, [root]);
  return useDeadlinePassed(armsAt);
}

function LanRequestSheet(props: {
  readonly pending: PendingLanRequest;
  readonly onAnswered: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useLocale();
  const { environmentId, environmentLabel, request } = props.pending;
  const [access, setAccess] = useState(request.access);
  const [bothWays, setBothWays] = useState(true);
  const [answering, setAnswering] = useState<"allow" | "decline" | "block" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const armed = useArmed();
  const now = toServerClock(environmentId, useNowMinuteMs());
  const allow = allowLanRequest(request, { access, bothWays });
  const mayAllow = useAtomValue(
    lanEnvironment.answer.permissionAtom(environmentId, { requestId: request.id, answer: allow }),
  );
  const busy = answering !== null;
  const mayAnswer = armed && !busy;
  const replaces = lanReplacesText(request);

  const answer = async (choice: LanAnswerInput["answer"]) => {
    setAnswering(choice.type);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      lanEnvironment.answer,
      { environmentId, input: { requestId: request.id, answer: choice } },
      { reportFailure: false },
    );
    // Stays busy once answered: the buttons are still there until the sheet leaves.
    if (result._tag === "Success") return props.onAnswered();
    setAnswering(null);
    setError(lanFailureText(result));
  };

  return (
    <SheetSettingsPage>
      <View layout={{ gap: 12, alignItems: "center" }}>
        <Text
          fontSize={20}
          fontWeight="bold"
          color={theme.foreground}
          textAlign="center"
          numberOfLines={0}
        >
          {m(
            msg`${{ computer: request.label }} wants to connect to ${{ environment: environmentLabel }}`,
          )}
        </Text>
        <LanCode code={request.code} fontSize={40} />
        <View layout={{ gap: 4, alignItems: "center" }}>
          <Text fontSize={16} color={theme.foreground} textAlign="center" numberOfLines={0}>
            {m(msg`Allow only if ${{ computer: request.label }} shows this code.`)}
          </Text>
          <Text
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            numberOfLines={1}
            iosRenderer="core-text"
          >
            {lanRequestOrigin(request)}
          </Text>
          <Text
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            numberOfLines={1}
            iosRenderer="core-text"
          >
            {m(lanRequestExpiryText(request, now))}
          </Text>
        </View>
      </View>
      {replaces === null ? null : <Note tone="warning">{m(replaces)}</Note>}
      <GroupedSection separated>
        <LanAccessRow
          title={m(
            msg`${{ computer: request.label }} can use ${{ environment: environmentLabel }}`,
          )}
          access={access}
          most={request.access}
          disabled={busy}
          onChange={setAccess}
        />
        {request.backAccess === null ? null : (
          <ToggleRow
            title={m(
              msg`${{ environment: environmentLabel }} can use ${{ computer: request.label }}`,
            )}
            description={lanBackAccessText(request, (level) => accessLabel(level, m), locale, m)}
            value={bothWays}
            disabled={busy}
            onChange={setBothWays}
          />
        )}
      </GroupedSection>
      {access === "full-access" ? null : <Note>{m(LAN_AGENTS_ONLY_TEXT)}</Note>}
      {mayAllow ? null : <Note tone="danger">{m(LAN_ALLOW_DENIED_TEXT)}</Note>}
      {error === null ? null : <Note tone="danger">{error}</Note>}
      <View layout={{ gap: 8 }}>
        <Button
          label={
            answering === "allow"
              ? m(msg("Allowing…"))
              : m(msg({ context: "verb, confirm button" })`Allow`)
          }
          tone="primary"
          fullWidth
          disabled={!mayAnswer || !mayAllow}
          onPress={() => void answer(allow)}
        />
        <Button
          label={m(msg("Not now"))}
          tone="secondary"
          fullWidth
          disabled={!mayAnswer}
          onPress={() => void answer({ type: "decline" })}
        />
        <Button
          label={m(msg`Block ${{ computer: request.label }}`)}
          tone="danger"
          fullWidth
          disabled={!mayAnswer}
          onPress={() => void answer({ type: "block" })}
        />
      </View>
      <Note>
        {m(msg`After you allow it, confirm the code on ${{ computer: request.label }} to finish.`)}
      </Note>
    </SheetSettingsPage>
  );
}
