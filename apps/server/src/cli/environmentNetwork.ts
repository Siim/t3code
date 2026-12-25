import * as NodeUtil from "node:util";

import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthEnvironmentScope,
  AuthMcpClientAccess,
  mcpClientScopes,
} from "@t3tools/contracts/auth";
import {
  type ExecutionEnvironmentPlatformOs,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import {
  LanAsk,
  type LanAskFailure,
  LanAskStatus,
  type LanDiscoveryStatus,
  LanError,
  type LanRequest,
  LanSnapshot,
} from "@t3tools/contracts/lan";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as Prompt from "effect/cli/Prompt";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { authLocationFlags, type CliAuthLocationFlags, resolveCliAuthConfig } from "./config.ts";

const SESSION_TTL = Duration.minutes(1);
/** Longer than a request stays open, since someone walks to the other computer in the meantime. */
const CONNECT_SESSION_TTL = Duration.minutes(10);
const REPLY_LIMIT = Duration.seconds(30);
const WITHDRAW_LIMIT = Duration.seconds(5);
/** How long to look for computers, and how long without news means everyone has answered. */
const SEARCH_LIMIT = Duration.seconds(4);
const SEARCH_QUIET = Duration.seconds(1);

class LanCommandError extends Schema.TaggedError<LanCommandError>()("LanCommandError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override readonly [Runtime.errorReported] = false;
}

const isLanCommandError = Schema.is(LanCommandError);
const isLanError = Schema.is(LanError);

/** Whether the server went away, rather than refused something. */
const lostServer = ({ cause }: LanCommandError) => cause !== undefined && !isLanError(cause);

const asCommandError = (cause: unknown) =>
  isLanCommandError(cause)
    ? cause
    : new LanCommandError({
        message: isLanError(cause)
          ? cause.message
          : "Could not reach the T3 Code server on this computer. Check that it is running and up to date.",
        cause,
      });

/** Text another computer chose, without anything that could move the cursor or reorder the line. */
const plain = (text: string) =>
  NodeUtil.stripVTControlCharacters(text)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
    .trim() || "Unnamed computer";

const withPlainLabel = <Row extends { readonly label: string }>(row: Row): Row => ({
  ...row,
  label: plain(row.label),
});

/** Cleans every name as it arrives, so no command can print a raw one. */
const withPlainNames = (snapshot: LanSnapshot): LanSnapshot => ({
  ...snapshot,
  machines: snapshot.machines.map(withPlainLabel),
  asks: snapshot.asks.map(withPlainLabel),
  requests: snapshot.requests.map((request) => ({
    ...withPlainLabel(request),
    address: plain(request.address),
    members: request.members.map(plain),
  })),
  peers: snapshot.peers.map((peer) => ({
    ...withPlainLabel(peer),
    introducedBy: peer.introducedBy === null ? null : plain(peer.introducedBy),
  })),
  blocked: snapshot.blocked.map(withPlainLabel),
});

/** JSON leaves C1 controls and direction marks as they are, and ids come from the network too. */
const escapeForTerminal = (json: string) =>
  json.replace(
    /[\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/** The running server's calls, through a session that ends with the scope. */
const openServer = Effect.fn("cli.lan.openServer")(function* (
  url: string,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  ttl: Duration.Duration,
) {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* Effect.acquireRelease(
    auth.issueSession({ scopes, subject: "cli", label: "t3 environment cli", ttl }),
    ({ sessionId }) => auth.revokeSession(sessionId).pipe(Effect.ignore({ log: true })),
  );
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(
        Socket.layerWebSocket(url, {
          headers: { authorization: `Bearer ${session.token}` },
        }).pipe(Layer.provide(NodeWS.layerWebSocketConstructor)),
      ),
      Layer.provide(RpcSerialization.layerJson),
    ),
  );
  return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
}, Effect.mapError(asCommandError));

/** The running server's view of the local network. */
const openLan = Effect.fn("cli.lan.open")(function* (
  url: string,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  ttl: Duration.Duration,
) {
  const client = yield* openServer(url, scopes, ttl);
  const incoming = yield* client[WS_METHODS.lanSubscribe]({}).pipe(
    Stream.map(withPlainNames),
    Stream.toQueue({ capacity: "unbounded" }),
  );
  const first = yield* Queue.take(incoming).pipe(
    Effect.timeout(REPLY_LIMIT),
    // A server from before these calls answers them with a defect.
    Effect.catchDefect((cause) => Effect.fail(asCommandError(cause))),
  );
  const state = yield* SubscriptionRef.make(first);
  const feed = yield* Queue.take(incoming).pipe(
    Effect.flatMap((next) => SubscriptionRef.set(state, next)),
    Effect.forever,
    Effect.forkScoped,
  );
  const request = <A, E, R>(call: Effect.Effect<A, E, R>) =>
    call.pipe(Effect.timeout(REPLY_LIMIT), Effect.mapError(asCommandError));
  return {
    current: SubscriptionRef.get(state),
    changes: SubscriptionRef.changes(state),
    /** Waits until the state is as described; fails when the server goes away. */
    until: (holds: (snapshot: LanSnapshot) => boolean) =>
      SubscriptionRef.changes(state).pipe(
        Stream.filter(holds),
        Stream.runHead,
        Effect.raceFirst(Fiber.join(feed)),
        Effect.mapError(asCommandError),
        Effect.asVoid,
      ),
    ask: (input: Parameters<(typeof client)[typeof WS_METHODS.lanAsk]>[0]) =>
      request(client[WS_METHODS.lanAsk](input)),
    // Making the links takes as long as the other computer does.
    finish: (askId: string) =>
      client[WS_METHODS.lanFinish]({ askIds: [askId] }).pipe(Effect.mapError(asCommandError)),
    cancel: (askIds: readonly [string, ...Array<string>]) =>
      request(client[WS_METHODS.lanCancel]({ askIds })),
    answer: (input: Parameters<(typeof client)[typeof WS_METHODS.lanAnswer]>[0]) =>
      request(client[WS_METHODS.lanAnswer](input)),
    unblock: (input: Parameters<(typeof client)[typeof WS_METHODS.lanUnblock]>[0]) =>
      request(client[WS_METHODS.lanUnblock](input)),
    forget: (input: Parameters<(typeof client)[typeof WS_METHODS.lanForget]>[0]) =>
      request(client[WS_METHODS.lanForget](input)),
  };
}, Effect.mapError(asCommandError));

type Lan = Effect.Success<ReturnType<typeof openLan>>;

const runWithServer = Effect.fn("cli.lan.runWithServer")(function* <A, E, R>(
  flags: CliAuthLocationFlags,
  use: (url: string, settingsPath: string) => Effect.Effect<A, E, R>,
) {
  const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
    quietLogs: true,
    prepareDirectories: false,
  });
  const running = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(running)) {
    return yield* new LanCommandError({
      message:
        "This needs a running T3 Code server on this computer. Start one with `t3 serve`, or `t3 service install` to keep it running, or select its --base-dir.",
    });
  }
  const url = new URL("/ws", running.value.origin);
  url.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, String(ORCHESTRATION_PROTOCOL_VERSION));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return yield* use(url.toString(), config.settingsPath).pipe(
    Effect.scoped,
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(ServerConfig.layer(config)),
      ),
    ),
    Effect.provideService(Logger.LogToStderr, true),
    Effect.provideService(References.MinimumLogLevel, "Error"),
  );
});

const runWithLan = <A, E, R>(
  flags: CliAuthLocationFlags,
  use: (
    open: (
      scopes: ReadonlyArray<AuthEnvironmentScope>,
      ttl?: Duration.Duration,
    ) => Effect.Effect<Lan, LanCommandError, EnvironmentAuth.EnvironmentAuth | Scope.Scope>,
    settingsPath: string,
  ) => Effect.Effect<A, E, R>,
) =>
  runWithServer(flags, (url, settingsPath) =>
    use((scopes, ttl = SESSION_TTL) => openLan(url, scopes, ttl), settingsPath),
  ).pipe(
    Effect.tapError((error) =>
      isLanCommandError(error) ? Console.error(error.message) : Effect.void,
    ),
  );

/** The links as the running server reaches them: only it holds the local network connections. */
export const linksOfRunningServer = (flags: CliAuthLocationFlags) =>
  runWithServer(flags, (url) =>
    openServer(url, [AuthAccessReadScope], SESSION_TTL).pipe(
      Effect.flatMap((client) => client[WS_METHODS.peerLinksList]({})),
      Effect.timeout(REPLY_LIMIT),
      Effect.map(({ links }) => links),
    ),
  );

const discoveryProblem = (discovery: LanDiscoveryStatus, settingsPath: string) => {
  switch (discovery) {
    case "on":
      return null;
    case "off":
      return `Connecting over the local network is off on this computer. Set "enableLanDiscovery": true in ${settingsPath}, and check that the server does not run with T3CODE_LAN_DISCOVERY=0.`;
    case "policy":
      return "An administrator's policy does not allow connecting this computer to others.";
    case "unavailable":
      return "This computer cannot look for others. In WSL, a container or a Linux virtual machine, T3 Code stays off the local network, and connected computers do not work either, until its server runs with T3CODE_LAN_DISCOVERY=1. Anywhere else, the system or network blocks multicast, and connected computers keep working.";
  }
};

/** The state once the computers on the network had time to answer. */
const searched = Effect.fn("cli.lan.search")(function* (lan: Lan) {
  if ((yield* lan.current).discovery === "on") {
    yield* lan.changes.pipe(
      Stream.debounce(SEARCH_QUIET),
      Stream.filter((snapshot) => snapshot.machines.length > 0),
      Stream.runHead,
      Effect.timeoutOption(SEARCH_LIMIT),
    );
  }
  return yield* lan.current;
});

const formatCode = (code: string) => `${code.slice(0, 3)} ${code.slice(3)}`;

const readCode = (text: string) => {
  const code = text.replace(/[\s-]/g, "");
  return /^\d{6}$/.test(code)
    ? Effect.succeed(code)
    : Effect.fail(new LanCommandError({ message: "A code has six digits, such as 482913." }));
};

const pickByName = <Row extends { readonly environmentId: string; readonly label: string }>(
  rows: ReadonlyArray<Row>,
  name: string,
  where: string,
) => {
  const wanted = name.trim();
  const byId = rows.filter((row) => row.environmentId === wanted);
  const [match, ...others] =
    byId.length > 0 ? byId : rows.filter((row) => row.label.toLowerCase() === wanted.toLowerCase());
  if (match === undefined) {
    return Effect.fail(
      new LanCommandError({
        message: `No computer called ${plain(name)} is ${where}. ${
          rows.length === 0
            ? "There are none."
            : `Choose from: ${rows.map((row) => row.label).join(", ")}.`
        }`,
      }),
    );
  }
  return others.length === 0
    ? Effect.succeed(match)
    : Effect.fail(
        new LanCommandError({
          message: `More than one computer called ${plain(name)} is ${where}. Use its id: ${[match, ...others].map((row) => plain(row.environmentId)).join(", ")}.`,
        }),
      );
};

const grants = (input: {
  readonly here: AuthMcpClientAccess | null;
  readonly there: AuthMcpClientAccess | null;
}) =>
  `Agents there get ${input.here ?? "no access"} here, and agents here get ${input.there ?? "no access"} there.`;

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit JSON instead of human-readable output."),
  Flag.withDefault(false),
);
const codeArgument = Argument.String("code").pipe(
  Argument.withDescription("The six digits both computers show, such as 482913."),
  // The code is shown as `482 913`, which a shell splits in two.
  Argument.atLeast(1),
  Argument.map((parts) => parts.join("")),
);
const computerArgument = Argument.String("name").pipe(
  Argument.withDescription("The computer's name or id."),
);

const OS_NAMES: Record<ExecutionEnvironmentPlatformOs, string> = {
  darwin: ", macOS",
  linux: ", Linux",
  windows: ", Windows",
  unknown: "",
};

const { discovery, machines, peers, requests, blocked } = LanSnapshot.fields;
const encodeFound = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ discovery, machines, peers })),
);
const encodeRequests = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ discovery, requests, blocked })),
);

const discoverCommand = Command.make("discover", { ...authLocationFlags, json: jsonFlag }).pipe(
  Command.withDescription(
    "List the computers running T3 Code on the local network, and whether each is connected.",
  ),
  Command.withHandler((flags) =>
    runWithLan(flags, (open, settingsPath) =>
      Effect.gen(function* () {
        const snapshot = yield* open([AuthAccessReadScope]).pipe(Effect.flatMap(searched));
        const found = new Set(snapshot.machines.map((machine) => machine.environmentId));
        const lines = [
          ...snapshot.machines.map((machine) => ({
            ...machine,
            state: machine.connected ? "connected" : "not connected",
          })),
          ...snapshot.peers
            .filter((peer) => !found.has(peer.environmentId))
            .map((peer) => ({
              ...peer,
              state: peer.reachable ? "connected" : "connected, does not answer now",
            })),
        ].map(
          (row) => `${row.label} (${plain(row.environmentId)})${OS_NAMES[row.os]}: ${row.state}`,
        );
        const problem = discoveryProblem(snapshot.discovery, settingsPath);
        if (flags.json) yield* Console.log(escapeForTerminal(encodeFound(snapshot)));
        else if (lines.length > 0) yield* Console.log(lines.join("\n"));
        else if (problem === null) {
          yield* Console.log("No other computer running T3 Code answered on this network.");
        }
        if (problem !== null) return yield* new LanCommandError({ message: problem });
      }),
    ),
  ),
);

const FAILURES: Record<LanAskFailure, string> = {
  unreachable: "it stopped answering, or a firewall is in the way",
  busy: "it has too many open requests, so try again later",
  refused: "it takes no requests from this computer",
  incompatible: "it runs a T3 Code version this one cannot connect to, so update both",
  identity: "the computer that answered is not the one you confirmed",
  link_failed: "both sides agreed, but the link could not be made",
};

/** `cancelled` is an ask that left the server's list without ending in a connection. */
type FollowedAsk = Omit<LanAsk, "status"> & {
  readonly status: LanAskStatus | "cancelled";
};

const encodeAsk = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      ...LanAsk.fields,
      status: Schema.Literals([...LanAskStatus.literals, "cancelled"]),
    }),
  ),
);

const isOpen = (ask: FollowedAsk) =>
  ask.status === "connecting" ||
  ask.status === "waiting" ||
  ask.status === "allowed" ||
  ask.status === "finishing";

const describeAsk = (ask: FollowedAsk, prompting: boolean) => {
  const code = ask.code === null ? "no code yet" : formatCode(ask.code);
  switch (ask.status) {
    case "connecting":
      return `${ask.label}: asking.`;
    case "waiting":
      return `${ask.label}: waiting for someone there to allow it. Code ${code}.`;
    case "allowed":
      return prompting
        ? `${ask.label}: says someone allowed it.`
        : `${ask.label}: says someone allowed it. If it shows ${code}, run \`t3 environment connect --confirm ${ask.code ?? ""}\`.`;
    case "finishing":
      return `${ask.label}: connecting.`;
    case "connected":
      return `${ask.label}: connected. ${grants({ here: ask.backAccess, there: ask.access })}`;
    case "declined":
      return `${ask.label}: someone there declined.`;
    case "expired":
      return `${ask.label}: the request expired.`;
    case "cancelled":
      return `${ask.label}: the request was cancelled.`;
    case "failed":
      return `${ask.label}: not connected, ${ask.failure === null ? "for an unknown reason" : FAILURES[ask.failure]}.`;
  }
};

const advance = (snapshot: LanSnapshot, last: FollowedAsk): FollowedAsk => {
  if (!isOpen(last)) return last;
  const listed = snapshot.asks.find((ask) => ask.id === last.id);
  if (listed !== undefined) return listed;
  // A client that shows the same ask may clear it as soon as it ends.
  const connected = snapshot.peers.some((peer) => peer.environmentId === last.environmentId);
  return { ...last, status: connected ? "connected" : "cancelled" };
};

/** Asks the person at this terminal. None when the ask ended before they answered. */
const personConfirms = (lan: Lan, ask: FollowedAsk, code: string) =>
  Prompt.run(
    // Takes a typed line, unlike Confirm, so one stray key cannot approve the next computer.
    Prompt.String({
      message: `Does ${ask.label} show ${formatCode(code)}? [y/N]`,
      validate: (value) =>
        /^\s*(?:y|yes|n|no)?\s*$/i.test(value)
          ? Effect.succeed(value)
          : Effect.fail("Answer y or n."),
    }),
  ).pipe(
    Effect.map((value) => Option.some(/^\s*y/i.test(value))),
    // The prompt reads Ctrl-C as a key, so no signal arrives.
    Effect.catchTags({ QuitError: () => Console.log("").pipe(Effect.andThen(Effect.interrupt)) }),
    Effect.raceFirst(
      lan
        .until((snapshot) => advance(snapshot, ask).status !== "allowed")
        .pipe(Effect.as(Option.none<boolean>())),
    ),
  );

/** Prints each ask's progress until all have ended, and returns how they ended. */
const follow = Effect.fn("cli.lan.follow")(function* (
  lan: Lan,
  started: ReadonlyArray<FollowedAsk>,
  options: { readonly json: boolean; readonly prompting: boolean; readonly confirmed?: string },
) {
  const answers = new Map<string, boolean>();
  if (options.confirmed !== undefined) answers.set(options.confirmed, true);
  const told = new Map<string, string>();
  const next = (snapshot: LanSnapshot, last: FollowedAsk): FollowedAsk => {
    const ask = advance(snapshot, last);
    if (ask.status !== "allowed") return ask;
    const answer = answers.get(ask.id);
    if (answer === undefined) return ask;
    return { ...ask, status: answer ? "finishing" : "cancelled" };
  };
  const render = (ask: FollowedAsk) =>
    options.json ? escapeForTerminal(encodeAsk(ask)) : describeAsk(ask, options.prompting);

  let asks = started;
  while (true) {
    const snapshot = yield* lan.current;
    asks = asks.map((ask) => next(snapshot, ask));
    for (const ask of asks) {
      const line = render(ask);
      if (told.get(ask.id) === line) continue;
      told.set(ask.id, line);
      yield* Console.log(line);
    }
    if (!asks.some(isOpen)) return asks;

    const allowed = options.prompting ? asks.find((ask) => ask.status === "allowed") : undefined;
    if (allowed !== undefined && allowed.code !== null) {
      const answer = yield* personConfirms(lan, allowed, allowed.code);
      if (Option.isNone(answer)) {
        // Leaves the line of the unanswered question.
        yield* Console.log("");
        continue;
      }
      answers.set(allowed.id, answer.value);
      if (answer.value) {
        yield* lan.finish(allowed.id).pipe(
          Effect.catchIf(
            (error) => isLanError(error.cause),
            (error) =>
              Effect.sync(() => answers.set(allowed.id, false)).pipe(
                Effect.andThen(Console.error(`${allowed.label}: ${error.message}`)),
              ),
          ),
        );
      } else {
        yield* lan.cancel([allowed.id]);
        yield* Console.log(
          "If it shows another code, something else on the network may have answered. Do not connect it.",
        );
      }
      continue;
    }
    yield* lan.until((latest) =>
      asks.some((ask) => render(next(latest, ask)) !== told.get(ask.id)),
    );
  }
});

const withdraw = Effect.fn("cli.lan.withdraw")(function* (
  lan: Lan,
  asks: ReadonlyArray<LanAsk>,
  interrupted: boolean,
) {
  const ours = new Set(asks.map((ask) => ask.id));
  const listed = (yield* lan.current).asks.filter((ask) => ours.has(ask.id));
  const [first, ...rest] = listed.map((ask) => ask.id);
  if (first === undefined) return;
  yield* lan.cancel([first, ...rest]);
  if (interrupted && listed.some(isOpen)) yield* Console.error("Cancelled the open requests.");
});

/** Says what became of `asks` when the server goes away, since nothing here can withdraw them then. */
const explainLost =
  (lan: Lan, asks: ReadonlyArray<LanAsk>) =>
  <A, R>(effect: Effect.Effect<A, LanCommandError, R>) =>
    effect.pipe(
      Effect.catchIf(
        lostServer,
        Effect.fnUntraced(function* (error) {
          const { asks: latest } = yield* lan.current;
          const open = asks
            .map((ask) => latest.find(({ id }) => id === ask.id) ?? ask)
            .filter(isOpen)
            .map(
              (ask) =>
                `  ${ask.label}: ${ask.code === null ? "no code yet" : `code ${formatCode(ask.code)}`}, until ${DateTime.formatIso(ask.expiresAt)}`,
            );
          if (open.length === 0) return yield* error;
          return yield* new LanCommandError({
            message: [
              "Lost the connection to the T3 Code server on this computer. These requests may still be open:",
              ...open,
              "To finish one, check that both computers show its code, then run `t3 environment connect --confirm <code>` here. To clear one, run `t3 environment deny <code>` on the other computer, or let it run out.",
            ].join("\n"),
            cause: error,
          });
        }),
      ),
    );

const askComputers = Effect.fn("cli.lan.ask")(function* (
  lan: Lan,
  settingsPath: string,
  flags: {
    readonly names: ReadonlyArray<string>;
    readonly all: boolean;
    readonly access: AuthMcpClientAccess;
    readonly oneWay: boolean;
    readonly json: boolean;
  },
) {
  const snapshot = yield* searched(lan);
  if (snapshot.machines.length === 0) {
    return yield* new LanCommandError({
      message:
        discoveryProblem(snapshot.discovery, settingsPath) ??
        "No other computer running T3 Code answered on this network.",
    });
  }
  const picked = flags.all
    ? snapshot.machines
    : yield* Effect.forEach(flags.names, (name) =>
        pickByName(snapshot.machines, name, "on this network"),
      );
  const wanted = [...new Map(picked.map((machine) => [machine.id, machine])).values()];
  const note = flags.json ? Console.error : Console.log;
  const toAsk: Array<string> = [];
  let connected = 0;
  for (const machine of wanted) {
    const open = snapshot.asks.find((ask) => ask.machineId === machine.id && isOpen(ask));
    if (machine.connected) {
      connected += 1;
      yield* note(`${machine.label}: already connected, left as it is.`);
    } else if (open !== undefined) {
      yield* note(
        `${machine.label}: already asked${open.code === null ? "" : `, with code ${formatCode(open.code)}`}. That request is open until ${DateTime.formatIso(open.expiresAt)}.`,
      );
    } else {
      toAsk.push(machine.id);
    }
  }

  const [first, ...rest] = toAsk;
  if (first !== undefined) {
    const before = new Set(snapshot.asks.map((ask) => ask.id));
    const oursIn = (latest: LanSnapshot) =>
      latest.asks.filter((ask) => toAsk.includes(ask.machineId) && !before.has(ask.id));
    const ended = yield* Effect.acquireUseRelease(
      lan
        .ask({
          machineIds: [first, ...rest],
          access: flags.access,
          backAccess: flags.oneWay ? null : flags.access,
        })
        .pipe(
          Effect.andThen(
            lan
              .until((latest) => oursIn(latest).length >= toAsk.length)
              .pipe(Effect.timeoutOption(WITHDRAW_LIMIT)),
          ),
          Effect.andThen(lan.current),
          Effect.map(oursIn),
        ),
      (asks) =>
        follow(lan, asks, {
          json: flags.json,
          prompting: !flags.json && Boolean(process.stdin.isTTY && process.stdout.isTTY),
        }).pipe(explainLost(lan, asks)),
      // Withdraws what is still open, and clears what ended from the list clients show.
      (asks, exit) =>
        withdraw(lan, asks, Exit.hasInterrupts(exit)).pipe(
          Effect.timeout(WITHDRAW_LIMIT),
          Effect.ignore({ log: true }),
        ),
    );
    connected += ended.filter((ask) => ask.status === "connected").length;
  }
  if (connected < wanted.length) {
    return yield* new LanCommandError({
      message: `${connected} of ${wanted.length} computers connected.`,
    });
  }
});

const askWithCode = Effect.fn("cli.lan.askWithCode")(function* (lan: Lan, text: string) {
  const code = yield* readCode(text);
  const [ask, ...others] = (yield* lan.current).asks.filter(
    (candidate) => candidate.code === code && isOpen(candidate),
  );
  if (ask === undefined) {
    return yield* new LanCommandError({
      message: `No open request from this computer has the code ${formatCode(code)}.`,
    });
  }
  if (others.length > 0) {
    return yield* new LanCommandError({
      message: `More than one request has the code ${formatCode(code)}, so none was confirmed. Ask again.`,
    });
  }
  if (ask.status === "waiting") {
    return yield* new LanCommandError({
      message: `Nobody at ${ask.label} has allowed this yet.`,
    });
  }
  return ask;
});

const confirmAsk = Effect.fn("cli.lan.confirm")(function* (lan: Lan, ask: LanAsk, json: boolean) {
  const [ended] = yield* (ask.status === "allowed" ? lan.finish(ask.id) : Effect.void).pipe(
    Effect.andThen(follow(lan, [ask], { json, prompting: false, confirmed: ask.id })),
    explainLost(lan, [ask]),
  );
  if (ended?.status !== "connected") {
    return yield* new LanCommandError({ message: `${ask.label} was not connected.` });
  }
});

const connectCommand = Command.make("connect", {
  ...authLocationFlags,
  names: Argument.String("name").pipe(
    Argument.withDescription("A computer's name or id, from `t3 environment discover`."),
    Argument.variadic(),
  ),
  all: Flag.Boolean("all").pipe(
    Flag.withDescription("Ask every computer that was found."),
    Flag.withDefault(false),
  ),
  access: Flag.Literals("access", AuthMcpClientAccess.literals).pipe(
    Flag.withDescription("What agents may do on the other computer. Defaults to full-access."),
    Flag.withDefault("full-access" as const),
  ),
  oneWay: Flag.Boolean("one-way").pipe(
    Flag.withDescription("Give agents on the other computer no access to this one."),
    Flag.withDefault(false),
  ),
  confirm: Flag.String("confirm").pipe(
    Flag.withDescription(
      "Finish the open request with this code, once you saw the same code on the other computer.",
    ),
    Flag.optional,
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription(
      "Print one JSON object per line for every change, and confirm with --confirm instead of a question.",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Ask computers on the local network to connect. Someone allows it on each one, then you confirm that both show the same code. Ctrl-C cancels open requests. Without a terminal, confirm by running this again with --confirm <code>.",
  ),
  Command.withHandler((flags) =>
    runWithLan(flags, (open, settingsPath) =>
      Effect.gen(function* () {
        const { confirm } = flags;
        if (Option.isSome(confirm)) {
          if (flags.all || flags.names.length > 0) {
            return yield* new LanCommandError({
              message: "--confirm takes only the code, without names or --all.",
            });
          }
          const ask = yield* open([AuthAccessReadScope]).pipe(
            Effect.flatMap((lan) => askWithCode(lan, confirm.value)),
            Effect.scoped,
          );
          // Letting that computer in takes holding what it gets, as asking did.
          const lan = yield* open(
            [
              AuthAccessReadScope,
              AuthAccessWriteScope,
              ...(ask.backAccess === null ? [] : mcpClientScopes(ask.backAccess)),
            ],
            CONNECT_SESSION_TTL,
          );
          return yield* confirmAsk(lan, ask, flags.json);
        }
        if (flags.all === flags.names.length > 0) {
          return yield* new LanCommandError({
            message:
              "Name the computers to ask, or pass --all. `t3 environment discover` lists them.",
          });
        }
        const lan = yield* open(
          [
            AuthAccessReadScope,
            AuthAccessWriteScope,
            ...(flags.oneWay ? [] : mcpClientScopes(flags.access)),
          ],
          CONNECT_SESSION_TTL,
        );
        yield* askComputers(lan, settingsPath, flags);
      }),
    ),
  ),
);

const describeRequest = (request: LanRequest) =>
  [
    `${request.label} (${request.address}): code ${formatCode(request.code)}${request.status === "allowed" ? ", allowed, waiting for that computer to confirm" : ""}`,
    `  ${grants({ here: request.access, there: request.backAccess })}`,
    ...(request.members.length > 0 && request.backAccess !== null
      ? [`  Allowing both ways also connects ${request.members.join(", ")}.`]
      : []),
    `  Expires ${DateTime.formatIso(request.expiresAt)}.`,
  ].join("\n");

const requestsCommand = Command.make("requests", { ...authLocationFlags, json: jsonFlag }).pipe(
  Command.withDescription(
    "List the computers that ask to connect to this one, with their codes, and the blocked ones.",
  ),
  Command.withHandler((flags) =>
    runWithLan(flags, (open, settingsPath) =>
      Effect.gen(function* () {
        const snapshot = yield* open([AuthAccessReadScope]).pipe(
          Effect.flatMap((lan) => lan.current),
        );
        const problem = discoveryProblem(snapshot.discovery, settingsPath);
        if (problem !== null) yield* Console.error(problem);
        if (flags.json) {
          return yield* Console.log(escapeForTerminal(encodeRequests(snapshot)));
        }
        yield* Console.log(
          snapshot.requests.length === 0
            ? "No computer is asking to connect."
            : `${snapshot.requests.map(describeRequest).join("\n\n")}\n\nAllow one only if the other computer shows the same code: \`t3 environment allow <code>\`.`,
        );
        if (snapshot.blocked.length > 0) {
          yield* Console.log(`Blocked: ${snapshot.blocked.map((row) => row.label).join(", ")}`);
        }
      }),
    ),
  ),
);

const requestWithCode = Effect.fn("cli.lan.requestWithCode")(function* (lan: Lan, text: string) {
  const code = yield* readCode(text);
  const [request, ...others] = (yield* lan.current).requests.filter((row) => row.code === code);
  if (request === undefined) {
    return yield* new LanCommandError({
      message: `No computer is asking with the code ${formatCode(code)}.`,
    });
  }
  if (others.length > 0) {
    return yield* new LanCommandError({
      message: `More than one computer is asking with the code ${formatCode(code)}, so none was answered. Have them ask again.`,
    });
  }
  return request;
});

const allowCommand = Command.make("allow", {
  ...authLocationFlags,
  code: codeArgument,
  access: Flag.Literals("access", AuthMcpClientAccess.literals).pipe(
    Flag.withDescription(
      "What agents on the other computer may do here. Defaults to what it asked for.",
    ),
    Flag.optional,
  ),
  oneWay: Flag.Boolean("one-way").pipe(
    Flag.withDescription("Take no access to the other computer in return."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Allow the computer that asks to connect and shows this code."),
  Command.withHandler((flags) =>
    runWithLan(flags, (open) =>
      Effect.gen(function* () {
        const request = yield* open([AuthAccessReadScope]).pipe(
          Effect.flatMap((lan) => requestWithCode(lan, flags.code)),
          Effect.scoped,
        );
        if (request.status === "allowed") {
          return yield* new LanCommandError({
            message: `${request.label} was already allowed. Confirm the code there, or deny it here and ask again.`,
          });
        }
        const access = Option.getOrElse(flags.access, () => request.access);
        const backAccess = flags.oneWay ? null : request.backAccess;
        // Granting access takes holding it, which is only known once the request is.
        const lan = yield* open([
          AuthAccessReadScope,
          AuthAccessWriteScope,
          ...mcpClientScopes(access),
        ]);
        yield* lan.answer({
          requestId: request.id,
          answer: { type: "allow", access, backAccess },
        });
        yield* Console.log(
          [
            `Allowed ${request.label}. ${grants({ here: access, there: backAccess })}`,
            ...(request.members.length > 0 && backAccess !== null
              ? [`This also connects ${request.members.join(", ")}.`]
              : []),
            `Now confirm the code ${formatCode(request.code)} on ${request.label}. Nothing is connected until then.`,
          ].join("\n"),
        );
      }),
    ),
  ),
);

const denyCommand = Command.make("deny", {
  ...authLocationFlags,
  code: codeArgument,
  block: Flag.Boolean("block").pipe(
    Flag.withDescription("Also take no more requests from that computer."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Deny the computer that asks to connect and shows this code."),
  Command.withHandler((flags) =>
    runWithLan(flags, (open) =>
      Effect.gen(function* () {
        const lan = yield* open([AuthAccessReadScope, AuthAccessWriteScope]);
        const request = yield* requestWithCode(lan, flags.code);
        yield* lan.answer({
          requestId: request.id,
          answer: { type: flags.block ? "block" : "decline" },
        });
        yield* Console.log(
          flags.block
            ? // Never put the name in the command: someone may paste it into a shell.
              `Denied and blocked ${request.label}. Undo it with \`t3 environment unblock <name>\`.`
            : `Denied ${request.label}.`,
        );
      }),
    ),
  ),
);

const disconnectCommand = Command.make("disconnect", {
  ...authLocationFlags,
  name: computerArgument,
}).pipe(
  Command.withDescription(
    "Disconnect a computer that was connected over the local network, in both directions.",
  ),
  Command.withHandler((flags) =>
    runWithLan(flags, (open) =>
      Effect.gen(function* () {
        const lan = yield* open([AuthAccessReadScope, AuthAccessWriteScope]);
        const peer = yield* pickByName((yield* lan.current).peers, flags.name, "connected");
        yield* lan.forget({ environmentId: peer.environmentId });
        yield* Console.log(`Disconnected ${peer.label}.`);
      }),
    ),
  ),
);

const unblockCommand = Command.make("unblock", {
  ...authLocationFlags,
  name: computerArgument,
}).pipe(
  Command.withDescription("Let a blocked computer ask to connect again."),
  Command.withHandler((flags) =>
    runWithLan(flags, (open) =>
      Effect.gen(function* () {
        const lan = yield* open([AuthAccessReadScope, AuthAccessWriteScope]);
        const row = yield* pickByName((yield* lan.current).blocked, flags.name, "blocked");
        yield* lan.unblock({ environmentId: row.environmentId });
        yield* Console.log(`${row.label} can ask to connect again.`);
      }),
    ),
  ),
);

/** `t3 environment` commands for computers on the local network. */
export const environmentNetworkCommands = [
  discoverCommand,
  connectCommand,
  requestsCommand,
  allowCommand,
  denyCommand,
  disconnectCommand,
  unblockCommand,
] as const;
