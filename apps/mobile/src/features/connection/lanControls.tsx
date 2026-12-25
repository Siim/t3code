import { formatLanCode, lanAccessUpTo } from "@t3tools/client-runtime/lan-network";
import { lanCallFailure } from "@t3tools/client-runtime/state/lan";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import type { SheetPage } from "../../components/ui/Sheet.types";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { cn } from "../../lib/cn";
import { SettingsSection } from "../settings/components/SettingsSection";
import { accessLabel, LINK_ACCESS_CHOICES } from "../threads/LinkRequestCard";

/**
 * Picks what agents on one computer may do on another, on a page pushed over the sheet that asks.
 * `most` leaves out the levels above it.
 */
export function useLanAccessPicker(input: {
  /** Who may do it where, above the levels. */
  readonly title: string;
  readonly initial: AuthMcpClientAccess;
  readonly most: AuthMcpClientAccess;
}) {
  const gt = useGT();
  const m = useMessages();
  const [access, setAccess] = useState(input.initial);
  const [picking, setPicking] = useState(false);
  const offered = lanAccessUpTo(input.most);
  const choices = LINK_ACCESS_CHOICES.filter((choice) => offered.includes(choice.access));
  const pages: ReadonlyArray<SheetPage> = picking
    ? [
        {
          key: "access",
          title: gt({ context: "noun, what agents may do on another computer" })`Access`,
          onBack: () => setPicking(false),
          children: (
            <SheetFormScrollView>
              <SettingsSection title={input.title}>
                {choices.map((choice, index) => (
                  <ListChoiceRow
                    key={choice.access}
                    label={m(choice.label)}
                    description={m(choice.description)}
                    selected={choice.access === access}
                    separated={index > 0}
                    onPress={() => {
                      setAccess(choice.access);
                      setPicking(false);
                    }}
                  />
                ))}
              </SettingsSection>
            </SheetFormScrollView>
          ),
        },
      ]
    : [];
  return { access, pages, pick: () => setPicking(true) };
}

export function LanAccessRow(props: {
  readonly label: string;
  readonly access: AuthMcpClientAccess;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  const choice = LINK_ACCESS_CHOICES.find(({ access }) => access === props.access);
  return (
    <ListRow
      label={props.label}
      detail={accessLabel(props.access, m)}
      {...(choice === undefined ? {} : { description: m(choice.description) })}
      disabled={props.disabled}
      onPress={props.onPress}
    />
  );
}

/** A code the person compares across two screens, read out digit by digit. */
export function LanCode(props: { readonly code: string; readonly large?: boolean }) {
  const gt = useGT();
  return (
    <Text
      accessibilityLabel={gt`Code ${{ code: props.code.split("").join(" ") }}`}
      className={cn(
        "font-t3-bold tabular-nums text-foreground",
        props.large ? "text-center text-4xl" : "text-xl",
      )}
    >
      {formatLanCode(props.code)}
    </Text>
  );
}

export function LanProblem({ text }: { readonly text: string | undefined }) {
  return text === undefined ? null : (
    <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
      {text}
    </Text>
  );
}

/** Runs one command at a time, by name, and keeps why the last one failed. */
export function useLanAction<Name extends string>() {
  const m = useMessages();
  // Two taps can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const [running, setRunning] = useState<Name | null>(null);
  const [problem, setProblem] = useState<string>();
  const run = async (
    name: Name,
    command: () => Promise<AtomCommandResult<unknown, unknown>>,
  ): Promise<boolean> => {
    if (inFlight.current) return false;
    inFlight.current = true;
    setRunning(name);
    setProblem(undefined);
    const result = await command();
    inFlight.current = false;
    setRunning(null);
    const failure = lanCallFailure(result);
    if (failure !== null) setProblem(m(failure));
    return result._tag === "Success";
  };
  return { running, problem, run };
}
