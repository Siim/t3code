import { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import type {
  LanAnswerInput,
  LanAsk,
  LanAskFailure,
  LanAskInput,
  LanCancelInput,
  LanErrorReason,
  LanMachine,
  LanPeer,
  LanRequest,
  LanSnapshot,
} from "@t3tools/contracts/lan";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import { type M, msg, part, plural } from "gt-i18n";

import { deadlineAfter, toServerClock } from "./clock.ts";
import type { EnvironmentPresentation } from "./connection/presentation.ts";
import { managedCapabilityDenial } from "./contractLabels.ts";
import type { Marked } from "./errors/translatable.ts";
import { formatConjunctionList } from "./listFormat.ts";

/** Whether an environment connects over the local network, and no managed policy forbids links. */
export const offersLanConnect = (
  config: Pick<ServerConfig, "environment" | "managedPolicy"> | null | undefined,
): boolean =>
  config?.environment.capabilities.lanConnect === true &&
  config.managedPolicy?.limits?.linkedEnvironments !== false;

/**
 * The environment "Connect your network" acts for: this computer's, else the one on screen, else
 * the first that can.
 */
export function pickLanEnvironment(input: {
  /** The one on the computer the app runs on, when there is one. */
  readonly thisComputer?: EnvironmentId | null;
  readonly onScreen: EnvironmentId | null;
  readonly environments: ReadonlyMap<
    EnvironmentId,
    Pick<EnvironmentPresentation, "connection" | "serverConfig">
  >;
  readonly mayAsk: (environmentId: EnvironmentId) => boolean;
}): EnvironmentId | null {
  const able = [...input.environments].flatMap(([environmentId, { connection, serverConfig }]) =>
    connection.phase === "connected" &&
    offersLanConnect(serverConfig) &&
    input.mayAsk(environmentId)
      ? [environmentId]
      : [],
  );
  return (
    [input.thisComputer, input.onScreen].find((first) => first != null && able.includes(first)) ??
    able[0] ??
    null
  );
}

const OS_NAMES: Record<ExecutionEnvironmentPlatformOs, string | null> = {
  darwin: "macOS",
  windows: "Windows",
  linux: "Linux",
  unknown: null,
};

export const lanOsName = (os: ExecutionEnvironmentPlatformOs): string | null => OS_NAMES[os];

const MOST_NAMES = 4;

/** "Mac mini, Office PC, and Linux box", cut short for a network with many computers. */
export function formatComputerNames(
  names: ReadonlyArray<string>,
  locale: string,
  resolve: M,
): string {
  if (names.length <= MOST_NAMES) return formatConjunctionList(names, locale, resolve);
  const shown = names.slice(0, MOST_NAMES - 1);
  const count = names.length - shown.length;
  return formatConjunctionList(
    [
      ...shown,
      resolve(
        msg({
          context: "ends a list of computer names, as in A, B, and 4 more",
        })`${{ count }} more`,
      ),
    ],
    locale,
    resolve,
  );
}

const askIsOpen = (ask: LanAsk): boolean =>
  ask.status === "connecting" ||
  ask.status === "waiting" ||
  ask.status === "allowed" ||
  ask.status === "finishing";

/** Asks still under way; the others have ended and only wait to be cleared. */
export const openAsks = (snapshot: LanSnapshot): ReadonlyArray<LanAsk> =>
  snapshot.asks.filter(askIsOpen);

/** Machines a person can ask now, by name. */
export function askableMachines(snapshot: LanSnapshot): ReadonlyArray<LanMachine> {
  // By machine id: after a restart there, the ask to the old id can no longer be answered.
  const asked = new Set(openAsks(snapshot).map((ask) => ask.machineId));
  return snapshot.machines
    .filter((machine) => !machine.connected && !asked.has(machine.id))
    .sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}

/** Machines a new ask can go to. One whose ask ended is asked again from its row in the list. */
export function unaskedMachines(snapshot: LanSnapshot): ReadonlyArray<LanMachine> {
  const listed = new Set(snapshot.asks.map((ask) => ask.environmentId));
  return askableMachines(snapshot).filter((machine) => !listed.has(machine.environmentId));
}

/** Comparing codes comes first while any ask is listed, unless the person goes on to ask more. */
export const lanConnectStep = (snapshot: LanSnapshot, askingMore: boolean): "pick" | "compare" =>
  snapshot.asks.length > 0 && !(askingMore && unaskedMachines(snapshot).length > 0)
    ? "compare"
    : "pick";

/** Clears the list once the person leaves it. Null while an ask is under way: those go on. */
export function clearEndedAsks(snapshot: LanSnapshot): LanCancelInput | null {
  const [first, ...rest] = snapshot.asks.map((ask) => ask.id);
  return first === undefined || openAsks(snapshot).length > 0 ? null : { askIds: [first, ...rest] };
}

/** What the form starts with. Every computer starts checked. */
export const LAN_ASK_DEFAULTS: {
  readonly access: AuthMcpClientAccess;
  readonly bothWays: boolean;
} = { access: "full-access", bothWays: true };

/** `unchecked` holds what the person turned off, so a computer found later starts checked. */
export function toggleComputer(
  unchecked: ReadonlySet<EnvironmentId>,
  { environmentId }: LanMachine,
): ReadonlySet<EnvironmentId> {
  const next = new Set(unchecked);
  if (!next.delete(environmentId)) next.add(environmentId);
  return next;
}

/** The ask for every computer left checked; null when none is. */
export function lanAskInput(input: {
  readonly machines: ReadonlyArray<LanMachine>;
  readonly unchecked: ReadonlySet<EnvironmentId>;
  readonly access: AuthMcpClientAccess;
  readonly bothWays: boolean;
}): LanAskInput | null {
  const { access, bothWays } = input;
  const [first, ...rest] = input.machines
    .filter((machine) => !input.unchecked.has(machine.environmentId))
    .map((machine) => machine.id);
  return first === undefined
    ? null
    : { machineIds: [first, ...rest], access, backAccess: bothWays ? access : null };
}

/** For the permission check: nobody can give others more access here than they hold themselves. */
export const lanGiveBackCheck = (access: AuthMcpClientAccess): LanAskInput => ({
  machineIds: ["any"],
  access,
  backAccess: access,
});

/** Asks a computer once more, as before. The new ask takes the place of the ended one. */
export function lanAskAgainInput({ machines }: LanSnapshot, ask: LanAsk): LanAskInput {
  // T3 Code may have restarted there since, which gives it another id.
  const machine =
    machines.find(({ id }) => id === ask.machineId) ??
    machines.find(({ environmentId }) => environmentId === ask.environmentId);
  return {
    machineIds: [machine?.id ?? ask.machineId],
    access: ask.access,
    backAccess: ask.backAccess,
  };
}

/** Asks someone allowed there, which finish once a person here confirms the codes match. */
export const finishableAskIds = (snapshot: LanSnapshot): ReadonlyArray<string> =>
  snapshot.asks.filter((ask) => ask.status === "allowed").map((ask) => ask.id);

/** "482913" as "482 913", easier to compare across two screens. */
export const formatLanCode = (code: string): string => code.replace(/^(\d{3})(\d{3})$/u, "$1 $2");

const ASK_FAILURE_TEXT: Record<LanAskFailure, Marked> = {
  unreachable: msg("Did not answer. Check that it is awake and its firewall allows T3 Code."),
  busy: msg("Has too many open requests. Try again later."),
  refused: msg("Does not accept requests from this computer."),
  incompatible: msg("Update T3 Code there first."),
  identity: msg("A different computer answered. Ask again."),
  link_failed: msg("Allowed, but could not connect. Ask again."),
};

const ASK_STATUS_TEXT: Record<Exclude<LanAsk["status"], "failed">, Marked> = {
  connecting: msg("Getting a code"),
  waiting: msg("Waiting for someone to allow it there"),
  allowed: msg({ context: "someone allowed this computer's request" })`Allowed`,
  finishing: msg({ context: "connection status" })`Connecting`,
  connected: msg({ context: "connection status" })`Connected`,
  declined: msg("Not allowed"),
  expired: msg("No answer in time"),
};

/** Warns before an ask or request takes the place of a computer that is already connected. */
export const lanReplacesText = ({
  replaces,
}: {
  readonly label: string;
  readonly replaces?: string | null | undefined;
}): Marked | null =>
  replaces
    ? msg`This will replace your existing connection to ${{ computer: replaces }}. Continue only if you reset T3 Code there.`
    : null;

/** How an ask shows in the list. */
export function lanAskRow(ask: LanAsk): {
  /** How it stands; for a failed one, why. */
  readonly text: Marked;
  readonly tone: "muted" | "success" | "danger";
  /** Null when there is nothing to compare. */
  readonly code: string | null;
  /** Cancelling also drops a computer whose code differs. */
  readonly action: "cancel" | "askAgain" | null;
  /** What to know before confirming its code. */
  readonly warning: Marked | null;
} {
  const { status, failure, code } = ask;
  const comparing = status === "waiting" || status === "allowed";
  return {
    text:
      status === "failed" ? ASK_FAILURE_TEXT[failure ?? "link_failed"] : ASK_STATUS_TEXT[status],
    tone:
      status === "failed"
        ? "danger"
        : status === "allowed" || status === "connected"
          ? "success"
          : "muted",
    code: comparing ? code : null,
    action:
      comparing || status === "connecting"
        ? "cancel"
        : status === "finishing" || status === "connected"
          ? null
          : "askAgain",
    warning: comparing ? lanReplacesText(ask) : null,
  };
}

/** The line above the listed asks: what to do now, or how they ended. */
export function lanAsksText(snapshot: LanSnapshot, locale: string, resolve: M): string {
  const { asks } = snapshot;
  if (openAsks(snapshot).length > 0) {
    return resolve(
      msg(
        "Allow this on each computer, but only if it shows the same code as here. Remove any that shows a different code. You can close this meanwhile.",
      ),
    );
  }
  if (!asks.every((ask) => ask.status === "connected")) {
    return resolve(msg("No more requests are waiting."));
  }
  const computers = formatComputerNames(
    asks.map((ask) => ask.label),
    locale,
    resolve,
  );
  return resolve(
    msg`${plural(
      { count: asks.length },
      {
        one: part`${{ computers }} is connected.`,
        other: part`${{ computers }} are connected.`,
      },
    )}`,
  );
}

export const askComputersLabel = (count: number): Marked =>
  count === 0
    ? msg("Ask computers")
    : msg`${plural(
        { count },
        {
          one: part`Ask ${{ count }} computer`,
          other: part`Ask ${{ count }} computers`,
        },
      )}`;

export const askMoreComputersLabel = (count: number): Marked =>
  msg`${plural(
    { count },
    {
      one: part`Ask ${{ count }} more computer`,
      other: part`Ask ${{ count }} more computers`,
    },
  )}`;

/** On the button that connects the asks in `finishableAskIds`. */
export const codesMatchedLabel = (count: number): Marked =>
  count === 0
    ? msg("Codes matched, connect")
    : msg`${plural(
        { count },
        {
          one: part`Code matched, connect ${{ count }}`,
          other: part`Codes matched, connect ${{ count }}`,
        },
      )}`;

/** Beside what opens the asks: those under way, else who can be asked. Null with neither to show. */
export function lanNearbyText(snapshot: LanSnapshot): Marked | null {
  const sent = openAsks(snapshot).length;
  if (sent > 0) {
    return msg`${plural(
      { count: sent },
      {
        one: part`${{ count: sent }} request sent`,
        other: part`${{ count: sent }} requests sent`,
      },
    )}`;
  }
  const found = askableMachines(snapshot).length;
  if (found > 0) {
    return msg`${plural(
      { count: found },
      {
        one: part`${{ count: found }} computer found`,
        other: part`${{ count: found }} computers found`,
      },
    )}`;
  }
  return snapshot.discovery === "on"
    ? msg("No other computers found yet. Open T3 Code on them.")
    : null;
}

const ACCESS_LEVELS = AuthMcpClientAccess.literals;

/** The levels up to `most`: whoever allows a request may lower what it asks, never raise it. */
export const lanAccessUpTo = (most: AuthMcpClientAccess): ReadonlyArray<AuthMcpClientAccess> =>
  ACCESS_LEVELS.slice(0, ACCESS_LEVELS.indexOf(most) + 1);

export const LAN_AGENTS_ONLY_TEXT = msg(
  "Without full access, only agents are connected. The apps are not connected to each other.",
);

/** One line on what the picked access means. `environment` is null for the computer in use. */
export function lanAccessText(input: {
  readonly access: AuthMcpClientAccess;
  readonly bothWays: boolean;
  readonly environment: string | null;
}): Marked {
  const { access, bothWays, environment } = input;
  if (access !== "full-access") return LAN_AGENTS_ONLY_TEXT;
  if (bothWays) {
    return msg(
      "Full access means agents on each computer can run commands and edit files on the others.",
    );
  }
  return environment === null
    ? msg(
        "Full access means agents on this computer can run commands and edit files on the others.",
      )
    : msg`Full access means agents on ${{ environment }} can run commands and edit files on the others.`;
}

/** Under the "Both ways" switch. `environment` is null for the computer in use. */
export const lanBothWaysText = (environment: string | null, mayGiveBack: boolean): Marked =>
  !mayGiveBack
    ? msg("You cannot give others this much access here")
    : environment === null
      ? msg("They can use this computer too, with the same access")
      : msg`They can use ${{ environment }} too, with the same access`;

/** Allows a request with what the person picked, never above what it asks. */
export const allowLanRequest = (
  request: LanRequest,
  picked: { readonly access: AuthMcpClientAccess; readonly bothWays: boolean },
) =>
  ({
    type: "allow",
    access: lanAccessUpTo(request.access).includes(picked.access) ? picked.access : request.access,
    backAccess: picked.bothWays ? request.backAccess : null,
  }) satisfies LanAnswerInput["answer"];

export const LAN_ALLOW_DENIED_TEXT = msg(
  "This connection cannot give that much access. Choose less.",
);

const ANSWER_DELAY_MS = 1_000;

/**
 * When the answers (Allow, Not now and Block) turn on for a request that shows now. Until then a
 * tap or key meant for what was there before, such as the last request, does nothing.
 */
export const lanAllowArmsAt = (): number => deadlineAfter(ANSWER_DELAY_MS);

/** Where a request comes from, for a person who has two computers with one name. */
export const lanRequestOrigin = ({ os, address }: LanRequest): string =>
  [lanOsName(os), address].filter((text) => text !== null).join(" · ");

/** What allowing both ways gives: the access there, and by name every computer it also connects. */
export function lanBackAccessText(
  request: LanRequest,
  accessLabel: (access: AuthMcpClientAccess) => string,
  locale: string,
  resolve: M,
): string {
  const computers = formatConjunctionList(request.members, locale, resolve);
  return [
    request.backAccess === null ? null : accessLabel(request.backAccess),
    request.members.length === 0 ? null : resolve(msg`Also connects ${{ computers }}`),
  ]
    .filter((text) => text !== null)
    .join(" · ");
}

const ERROR_TEXT: Record<LanErrorReason, Marked> = {
  disabled: msg("Connecting over the local network is turned off."),
  not_found: msg("That computer or request is no longer there."),
  expired: msg("That request expired and has to be sent again."),
  not_allowed: msg("The other computer has not allowed this yet."),
  storage: msg("Could not save the change. Try again."),
};

const isLanErrorReason = (reason: unknown): reason is LanErrorReason =>
  typeof reason === "string" && Object.hasOwn(ERROR_TEXT, reason);

/** What to show when a call failed. Takes any failure, and never passes its own message on. */
export function lanErrorText(error: unknown): Marked {
  if (typeof error === "object" && error !== null && "_tag" in error) {
    if (error._tag === "LanError" && "reason" in error && isLanErrorReason(error.reason)) {
      return ERROR_TEXT[error.reason];
    }
    if (error._tag === "EnvironmentAuthorizationError") {
      return msg("This connection does not have permission to do that.");
    }
  }
  return msg("That did not work. Try again.");
}

export interface PendingLanRequest {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly request: LanRequest;
}

/** The code is part of it: a request that comes back with another code is a new question. */
export const lanRequestKey = ({
  environmentId,
  request,
}: Pick<PendingLanRequest, "environmentId" | "request">): string =>
  JSON.stringify([environmentId, request.id, request.code]);

/** Requests that have not run out. `now` is on the clock of the environment that has them. */
export const currentLanRequests = (snapshot: LanSnapshot, now: number): ReadonlyArray<LanRequest> =>
  snapshot.requests.filter((request) => DateTime.toEpochMillis(request.expiresAt) > now);

/** In whole minutes, so nothing redraws every second. `now` is on that environment's clock. */
export function lanRequestExpiryText({ expiresAt }: LanRequest, now: number): Marked {
  const minutes = Math.floor((DateTime.toEpochMillis(expiresAt) - now) / 60_000);
  return minutes <= 0
    ? msg("Expires in less than a minute")
    : msg`${plural(
        { minutes },
        {
          one: part`Expires in ${{ minutes }} minute`,
          other: part`Expires in ${{ minutes }} minutes`,
        },
      )}`;
}

/** A request in settings. An allowed one can be taken back until its code is confirmed there. */
export function lanRequestRow(
  request: LanRequest,
  now: number,
  resolve: M,
): {
  readonly title: string;
  readonly description: string;
  readonly action: "review" | "cancel";
} {
  const computer = request.label;
  const code = formatLanCode(request.code);
  return request.status === "pending"
    ? {
        title: resolve(msg`${{ computer }} wants to connect`),
        description: [
          resolve(msg`Code ${{ code }}`),
          resolve(lanRequestExpiryText(request, now)),
        ].join(" · "),
        action: "review",
      }
    : {
        title: computer,
        description: resolve(msg`Allowed. Now confirm code ${{ code }} on ${{ computer }}.`),
        action: "cancel",
      };
}

/**
 * The request to ask about now, leaving out those `closed` here without an answer. It stays on
 * `currentKey` until that one ends or is closed, so a tap meant for one computer never answers
 * another that took its place.
 */
export function shownLanRequest(
  pending: ReadonlyArray<PendingLanRequest>,
  closed: ReadonlySet<string>,
  currentKey: string | null,
): PendingLanRequest | null {
  const waiting = pending.filter((entry) => !closed.has(lanRequestKey(entry)));
  return waiting.find((entry) => lanRequestKey(entry) === currentKey) ?? waiting[0] ?? null;
}

/**
 * Requests a person still has to answer, across environments, oldest first. `now` is this
 * device's clock.
 */
export function pendingLanRequests(
  rows: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly snapshot: LanSnapshot | null;
  }>,
  now: number,
): ReadonlyArray<PendingLanRequest> {
  return rows
    .flatMap(({ environmentId, environmentLabel, snapshot }) =>
      snapshot === null
        ? []
        : currentLanRequests(snapshot, toServerClock(environmentId, now))
            .filter((request) => request.status === "pending")
            .map((request) => ({ environmentId, environmentLabel, request })),
    )
    .sort(
      (a, b) =>
        DateTime.toEpochMillis(a.request.expiresAt) - DateTime.toEpochMillis(b.request.expiresAt),
    );
}

/** A connected computer in one line: whether it answers, who may use whom, and who added it. */
export function lanPeerText(
  peer: LanPeer,
  environment: string,
  accessLabel: (access: AuthMcpClientAccess) => string,
  resolve: M,
): string {
  const there = peer.access === null ? null : accessLabel(peer.access);
  const here = peer.granted === null ? null : accessLabel(peer.granted);
  return [
    resolve(lanPeerStatusText(peer)),
    ...(there !== null && peer.access === peer.granted
      ? [resolve(msg`${{ access: there }} both ways`)]
      : [
          there === null ? null : resolve(msg`${{ environment }} can use it: ${{ access: there }}`),
          here === null ? null : resolve(msg`It can use ${{ environment }}: ${{ access: here }}`),
        ]),
    peer.introducedBy === null ? null : resolve(msg`Added by ${{ computer: peer.introducedBy }}`),
  ]
    .filter((text) => text !== null)
    .join(" · ");
}

export const lanPeerStatusText = (peer: LanPeer): Marked =>
  peer.reachable ? ASK_STATUS_TEXT.connected : msg("Not answering right now");

/** Asks before two computers are disconnected. */
export const lanDisconnectQuestion = (
  environment: string,
  computer: string,
): { readonly title: Marked; readonly message: Marked } => ({
  title: msg`Disconnect ${{ computer }}?`,
  message: msg`${{ environment }} and ${{ computer }} can no longer use each other. Their connections to other computers stay.`,
});

/** The "Visible on your network" switch of an environment. */
export function lanVisibility(
  input: {
    readonly config: Pick<ServerConfig, "managedPolicy" | "settings">;
    readonly snapshot: LanSnapshot | null;
    readonly environment: string;
  },
  resolve: M,
): {
  readonly on: boolean;
  /** Why nobody can change it here. */
  readonly denial: string | undefined;
  /** Why computers cannot find each other although it is on. */
  readonly problem: string | undefined;
} {
  const { managedPolicy: policy, settings } = input.config;
  const { environment } = input;
  const discovery = input.snapshot?.discovery;
  return {
    on: settings.enableLanDiscovery && discovery !== "policy",
    denial:
      managedCapabilityDenial(policy, "remoteClients", resolve) ??
      (policy !== undefined &&
      (discovery === "policy" || isManagedSettingPath(policy, "enableLanDiscovery"))
        ? resolve(msg`Managed by ${{ organization: policy.organization }}.`)
        : undefined),
    problem:
      discovery === "unavailable"
        ? resolve(
            msg`${{ environment }} cannot look for others on this network. If a firewall or the network itself blocks it, connected computers still work. In WSL, a container or a Linux virtual machine, nothing works until T3 Code is started there with ${{ setting: "T3CODE_LAN_DISCOVERY=1" }}.`,
          )
        : // The setting is on, so what turned it off is how the server was started.
          discovery === "off" && settings.enableLanDiscovery
          ? resolve(
              msg`T3 Code on ${{ environment }} was started with ${{ variable: "T3CODE_LAN_DISCOVERY" }} off, so it does not look for other computers.`,
            )
          : undefined,
  };
}

export const LAN_NOT_ALLOWED_TEXT = msg(
  "Your organization does not allow connecting computers over the local network.",
);

/** In place of the list when there is no computer to ask. */
export function lanNothingFoundText(
  input: Parameters<typeof lanVisibility>[0] & { readonly snapshot: LanSnapshot },
  locale: string,
  resolve: M,
): string {
  const { snapshot, environment } = input;
  if (snapshot.discovery === "policy") return resolve(LAN_NOT_ALLOWED_TEXT);
  const { problem } = lanVisibility(input, resolve);
  if (problem !== undefined) return problem;
  if (snapshot.discovery === "off") {
    return resolve(
      msg`${{ environment }} is not visible on your network, so it does not look for other computers either.`,
    );
  }
  const connected = snapshot.machines.filter((machine) => machine.connected);
  if (connected.length === 0) {
    return resolve(
      msg("Looking for other computers running T3 Code. They appear here once they are found."),
    );
  }
  const computers = formatComputerNames(
    connected.map((machine) => machine.label),
    locale,
    resolve,
  );
  return resolve(
    msg`${plural(
      { count: connected.length },
      {
        one: part`${{ computers }} is connected. Others appear here once they are found.`,
        other: part`${{ computers }} are connected. Others appear here once they are found.`,
      },
    )}`,
  );
}
