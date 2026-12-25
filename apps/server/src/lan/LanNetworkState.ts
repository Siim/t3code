import { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  LAN_MAX_MACHINES,
  type LanAsk,
  type LanMachine,
  type LanSnapshot,
} from "@t3tools/contracts/lan";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";

import type { LanSighting } from "./LanBeacon.ts";
import type { LanAddress } from "./LanChannel.ts";
import type { LanPeerRecord, LanRefusalRecord } from "./LanPeers.ts";
import type { LanAskOpen, LanAskOpened, LanHello, LanIntroducedMachine } from "./LanProtocol.ts";

/** How long a request can be answered and finished, counted on each side from when it began. */
export const ASK_LIFETIME = Duration.minutes(5);
/** An asker shows its key right after `opened`, so one that does not frees its slot soon. */
const REVEAL_LIFETIME = Duration.seconds(30);
/** How long after finishing an asker may still introduce the machines it asked together. */
export const INTRODUCTION_LIFETIME = Duration.hours(1);

const MAX_OPEN_REQUESTS = 5;
/** In any `ASK_LIFETIME`, so this limits how often somebody in between can guess at one code. */
const MAX_OPENS = 12;
/** So that it takes more than two addresses to keep everybody else out. */
const MAX_OPENS_PER_ADDRESS = 4;

/** The other machine's public key, and the channel key derived from it. */
interface ConfirmedKey {
  readonly publicKey: string;
  readonly key: Uint8Array;
}

interface Sighted {
  readonly sighting: LanSighting;
  /** Null until it answered. */
  readonly hello: LanHello | null;
}

export interface AskState extends LanAsk {
  readonly target: LanAddress;
  /** What was offered back; the other side may take less, never more. */
  readonly offered: AuthMcpClientAccess | null;
  readonly group: string;
  readonly confirmed: ConfirmedKey | null;
  /** The link this environment already had to that environment ID, over any route, by its name. */
  readonly linkedAs: string | null;
  /** The person here confirmed the code and the key answered, so its link back may come in. */
  readonly trusted: boolean;
}

/** The machines of one `ask` that ended up connected, for introducing them to each other. */
interface GroupState {
  readonly endsAt: number;
  readonly joined: ReadonlyMap<
    EnvironmentId,
    { readonly askId: string; readonly access: AuthMcpClientAccess }
  >;
  /** Pairs that were introduced, by `pairOf`. */
  readonly introduced: ReadonlySet<string>;
  /** Connected before, and named in every ask of the group, so each new machine joins them too. */
  readonly standing: ReadonlyArray<EnvironmentId>;
}

export interface RequestState {
  /**
   * Names it to clients here, and never leaves this machine. The asker picks `askId`, which anyone
   * on the network can read and reuse, so an answer by that could land on another request.
   */
  readonly id: string;
  readonly open: LanAskOpen;
  readonly opened: LanAskOpened;
  /** Those it named, without any that a person here turned away. */
  readonly members: LanAskOpen["members"];
  readonly address: string;
  readonly phase: "opened" | "pending" | "allowed" | "declined" | "completed";
  readonly confirmed: ConfirmedKey | null;
  /** As on an ask. */
  readonly linkedAs: string | null;
  readonly code: string | null;
  readonly access: AuthMcpClientAccess;
  readonly backAccess: AuthMcpClientAccess | null;
  readonly expiresAt: number;
  /** When it is dropped: later than `expiresAt` once completed, sooner while no key was shown. */
  readonly endsAt: number;
}

/** A machine an asker vouched for, which may now exchange link codes with this one. */
export interface IntroductionState {
  readonly machine: LanIntroducedMachine;
  readonly key: Uint8Array;
  readonly introducedBy: string;
  /** This side already sent its link code, so the link back may come in. */
  readonly trusted: boolean;
  readonly endsAt: number;
}

interface PeerState {
  readonly record: LanPeerRecord;
  /** Null when nothing may use the network here, or its stored key is damaged. */
  readonly key: Uint8Array | null;
  readonly reachable: boolean;
}

export interface LanNetworkState {
  /** Whether what was saved has been read. Until then this says nothing about it. */
  readonly loaded: boolean;
  /** Why nothing may listen here at all, fixed when the server starts. */
  readonly shut: "policy" | "off" | "unavailable" | null;
  readonly enabled: boolean;
  readonly multicast: boolean;
  readonly listenFailed: boolean;
  /** The port this server listens on, once it does. */
  readonly port: number | null;
  readonly sighted: ReadonlyMap<string, Sighted>;
  readonly asks: ReadonlyMap<string, AskState>;
  readonly groups: ReadonlyMap<string, GroupState>;
  /** By `askId`, which is how the asker names them. */
  readonly requests: ReadonlyMap<string, RequestState>;
  /** Every key and nonce handed to a stranger lately, whether or not a request came of it. */
  readonly opens: ReadonlyArray<{ readonly address: string; readonly at: number }>;
  readonly introductions: ReadonlyMap<EnvironmentId, IntroductionState>;
  readonly peers: ReadonlyMap<EnvironmentId, PeerState>;
  readonly refusals: ReadonlyArray<LanRefusalRecord>;
}

export const initialState = (shut: LanNetworkState["shut"]): LanNetworkState => ({
  loaded: false,
  shut,
  enabled: false,
  multicast: true,
  listenFailed: false,
  port: null,
  sighted: new Map(),
  asks: new Map(),
  groups: new Map(),
  requests: new Map(),
  opens: [],
  introductions: new Map(),
  peers: new Map(),
  refusals: [],
});

export const withEntry = <K, V>(map: ReadonlyMap<K, V>, key: K, value: V): ReadonlyMap<K, V> =>
  new Map(map).set(key, value);

export const withEntries = <K, V>(
  map: ReadonlyMap<K, V>,
  keep: (value: V, key: K) => boolean,
): ReadonlyMap<K, V> => new Map([...map].filter(([key, value]) => keep(value, key)));

/** Changes one ask, or nothing when it is gone or `when` says it moved on. */
export const patchAsk = (
  state: LanNetworkState,
  askId: string,
  patch: Partial<AskState>,
  when: (ask: AskState) => boolean = () => true,
): LanNetworkState => {
  const ask = state.asks.get(askId);
  return ask === undefined || !when(ask)
    ? state
    : { ...state, asks: withEntry(state.asks, askId, { ...ask, ...patch }) };
};

export const patchPeer = (
  state: LanNetworkState,
  environmentId: EnvironmentId,
  patch: Partial<PeerState>,
): LanNetworkState => {
  const peer = state.peers.get(environmentId);
  return peer === undefined
    ? state
    : { ...state, peers: withEntry(state.peers, environmentId, { ...peer, ...patch }) };
};

/**
 * Takes a machine out, with everything that could connect it again without a person: its own
 * requests, and what other machines and groups say about it.
 */
export const withoutMachine = (
  state: LanNetworkState,
  environmentId: EnvironmentId,
): LanNetworkState => {
  const isOther = (_: unknown, id: EnvironmentId) => id !== environmentId;
  return {
    ...state,
    peers: withEntries(state.peers, isOther),
    introductions: withEntries(state.introductions, isOther),
    asks: new Map(
      [...state.asks].map(([id, ask]) => [
        id,
        ask.environmentId === environmentId && ask.status === "finishing"
          ? { ...ask, status: "failed", failure: "link_failed", trusted: false }
          : ask,
      ]),
    ),
    groups: new Map(
      [...state.groups].map(([id, group]) => [
        id,
        {
          ...group,
          joined: withEntries(group.joined, isOther),
          standing: group.standing.filter((other) => other !== environmentId),
        },
      ]),
    ),
    requests: new Map(
      [...state.requests]
        .filter(([, { open }]) => open.environmentId !== environmentId)
        .map(([askId, request]) => [
          askId,
          {
            ...request,
            members: request.members.filter((member) => member.environmentId !== environmentId),
          },
        ]),
    ),
  };
};

export const isBlocked = (state: LanNetworkState, publicKey: string) =>
  state.refusals.some((other) => other.kind === "blocked" && other.publicKey === publicKey);

export const isOpenAsk = (ask: AskState) =>
  ask.status === "connecting" || ask.status === "waiting" || ask.status === "allowed";

const isOpenRequest = (request: RequestState) =>
  request.phase === "opened" || request.phase === "pending" || request.phase === "allowed";

const rank = (access: AuthMcpClientAccess) => AuthMcpClientAccess.literals.indexOf(access);

export const lowerAccess = (a: AuthMcpClientAccess, b: AuthMcpClientAccess) =>
  rank(a) <= rank(b) ? a : b;

/** Whether `access` is no more than `limit`, where null allows nothing. */
export const isWithin = (access: AuthMcpClientAccess | null, limit: AuthMcpClientAccess | null) =>
  access === null || (limit !== null && rank(access) <= rank(limit));

/** Whether each of the two can already run anything on the other. */
export const isFullPeer = (peer: PeerState | undefined) =>
  peer?.record.access === "full-access" && peer.record.granted === "full-access";

export const pairOf = (a: EnvironmentId, b: EnvironmentId) => JSON.stringify([a, b].sort());

export const forwardUrl = (port: number) => `http://127.0.0.1:${port}`;

/** Drops what ran out of time. Timers call it, and so does every step that must not act late. */
export const prune = (state: LanNetworkState, now: number): LanNetworkState => {
  const lives = (entry: { readonly endsAt: number }) => now < entry.endsAt;
  return {
    ...state,
    asks: new Map(
      [...state.asks].map(([id, ask]) => [
        id,
        isOpenAsk(ask) && now >= DateTime.toEpochMillis(ask.expiresAt)
          ? { ...ask, status: "expired" as const }
          : ask,
      ]),
    ),
    groups: withEntries(state.groups, lives),
    requests: withEntries(state.requests, lives),
    introductions: withEntries(state.introductions, lives),
    opens: state.opens.filter((open) => now - open.at < Duration.toMillis(ASK_LIFETIME)),
  };
};

type AskRefusal = "refused" | "busy";

/**
 * Takes a stranger's request, or says why not. Each one taken hands out a nonce, which is one
 * guess at a matching code for somebody in between, so the limits count it even if nothing follows.
 * They go by address: refusing an environment ID would let anybody keep its real owner out.
 */
export const takeOpen = (
  before: LanNetworkState,
  input: {
    readonly id: string;
    readonly open: LanAskOpen;
    readonly opened: LanAskOpened;
    readonly address: string;
    readonly now: number;
  },
): readonly [AskRefusal | null, LanNetworkState] => {
  const { id, open, opened, address, now } = input;
  const state = prune(before, now);
  if (
    !state.enabled ||
    open.environmentId === opened.environmentId ||
    state.requests.has(open.askId)
  ) {
    return ["refused", state];
  }
  const requests = [...state.requests.values()];
  const fromSame = requests.filter(
    (request) => request.phase !== "completed" && request.address === address,
  );
  if (fromSame.some((request) => request.phase === "declined")) return ["refused", state];
  if (
    fromSame.length > 0 ||
    requests.filter(isOpenRequest).length >= MAX_OPEN_REQUESTS ||
    state.opens.length >= MAX_OPENS ||
    state.opens.filter((earlier) => earlier.address === address).length >= MAX_OPENS_PER_ADDRESS
  ) {
    return ["busy", state];
  }
  return [
    null,
    {
      ...state,
      opens: [...state.opens, { address, at: now }],
      requests: withEntry(state.requests, open.askId, {
        id,
        open,
        opened,
        members: open.members.filter(
          (member) => !state.refusals.some((other) => other.environmentId === member.environmentId),
        ),
        address,
        phase: "opened",
        confirmed: null,
        linkedAs: null,
        code: null,
        access: open.access,
        backAccess: open.backAccess,
        expiresAt: now + Duration.toMillis(ASK_LIFETIME),
        endsAt: now + Duration.toMillis(REVEAL_LIFETIME),
      }),
    },
  ];
};

/** The key a person here just confirmed for a machine, before the two are connected. */
const confirmedKeyOf = (state: LanNetworkState, environmentId: EnvironmentId, now: number) => {
  const allowed = [...state.requests.values()].find(
    (request) =>
      (request.phase === "allowed" || request.phase === "completed") &&
      request.open.environmentId === environmentId &&
      now < request.expiresAt,
  );
  const finishing = [...state.asks.values()].find(
    (ask) => ask.environmentId === environmentId && ask.status === "finishing",
  );
  return {
    key: allowed?.confirmed ?? finishing?.confirmed ?? undefined,
    trusted: finishing?.trusted === true,
  };
};

/**
 * The key a connection from `environmentId` must hold. `control` opens as soon as a person here
 * allowed the machine; `data`, which leads to this environment's own server, only once both people
 * agreed, and only when that machine was given something here.
 */
export const keyFor = (
  state: LanNetworkState,
  environmentId: EnvironmentId,
  use: "control" | "data",
  now: number,
): Uint8Array | null => {
  const peer = state.peers.get(environmentId);
  const { key: confirmed, trusted } = confirmedKeyOf(state, environmentId, now);
  const introduction = state.introductions.get(environmentId);
  const introduced =
    introduction !== undefined && now < introduction.endsAt ? introduction : undefined;
  if (use === "control") return confirmed?.key ?? introduced?.key ?? peer?.key ?? null;
  if (confirmed !== undefined && trusted) return confirmed.key;
  if (introduced?.trusted) return introduced.key;
  // A machine with a new key replaces the one that held the name before, so the old key is out.
  const replaced = confirmed !== undefined && confirmed.publicKey !== peer?.record.publicKey;
  return peer !== undefined && peer.record.granted !== null && !replaced ? peer.key : null;
};

const sameAddress = (a: LanAddress, b: LanAddress) => a.address === b.address && a.port === b.port;

/** Where a machine says it is now. Only its key proves that, so these are places to try. */
export const candidatesOf = (
  state: LanNetworkState,
  environmentId: EnvironmentId,
): ReadonlyArray<LanAddress> =>
  [...state.sighted.values()].flatMap(({ sighting, hello }) =>
    hello?.environmentId === environmentId
      ? [{ address: sighting.address, port: sighting.port }]
      : [],
  );

/** `addresses` in order, each one once. */
export const distinctAddresses = (addresses: ReadonlyArray<LanAddress>) =>
  addresses.filter(
    (address, index) => addresses.findIndex((other) => sameAddress(other, address)) === index,
  );

/**
 * The machines to offer: answered, not this one, not one that shows a blocked key, and each
 * environment once. A blocked one could show another, and would then be asked like any stranger.
 */
export const machinesOf = (
  state: LanNetworkState,
  self: EnvironmentId,
): ReadonlyArray<LanMachine & { readonly target: LanAddress }> => {
  if (!state.enabled) return [];
  const seen = new Set([self]);
  return [...state.sighted.values()]
    .flatMap(({ sighting, hello }) => {
      if (hello === null || seen.has(hello.environmentId) || isBlocked(state, hello.publicKey)) {
        return [];
      }
      seen.add(hello.environmentId);
      return [
        {
          id: hello.id,
          environmentId: hello.environmentId,
          label: hello.label,
          os: hello.os,
          connected: state.peers.get(hello.environmentId)?.reachable === true,
          target: { address: sighting.address, port: sighting.port },
        },
      ];
    })
    .sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id))
    .slice(0, LAN_MAX_MACHINES);
};

/** What finishing would replace. A link over another route names no key, so it may be the same. */
const replacedBy = (
  state: LanNetworkState,
  environmentId: EnvironmentId,
  { confirmed, linkedAs }: Pick<AskState, "confirmed" | "linkedAs">,
) => {
  const known = state.peers.get(environmentId)?.record;
  if (confirmed === null || known?.publicKey === confirmed.publicKey) return null;
  return known?.label ?? linkedAs;
};

export const snapshotOf = (state: LanNetworkState, self: EnvironmentId): LanSnapshot => ({
  discovery:
    state.shut ??
    (!state.enabled ? "off" : state.multicast && !state.listenFailed ? "on" : "unavailable"),
  machines: machinesOf(state, self).map(({ target: _, ...machine }) => machine),
  asks: [...state.asks.values()].map((ask) => ({
    id: ask.id,
    machineId: ask.machineId,
    environmentId: ask.environmentId,
    label: ask.label,
    os: ask.os,
    status: ask.status,
    code: ask.code,
    access: ask.access,
    backAccess: ask.backAccess,
    failure: ask.failure,
    replaces: replacedBy(state, ask.environmentId, ask),
    expiresAt: ask.expiresAt,
  })),
  requests: [...state.requests.values()].flatMap((request) =>
    request.code !== null && (request.phase === "pending" || request.phase === "allowed")
      ? [
          {
            id: request.id,
            environmentId: request.open.environmentId,
            label: request.open.label,
            os: request.open.os,
            address: request.address,
            code: request.code,
            status: request.phase,
            access: request.access,
            backAccess: request.backAccess,
            members: request.members.map((member) => member.label),
            replaces: replacedBy(state, request.open.environmentId, request),
            expiresAt: DateTime.makeUnsafe(request.expiresAt),
          },
        ]
      : [],
  ),
  peers: [...state.peers.values()]
    .map(({ record, reachable }) => ({
      environmentId: record.environmentId,
      label: record.label,
      os: record.os,
      url: forwardUrl(record.forwardPort ?? 0),
      reachable,
      access: record.access,
      granted: record.granted,
      introducedBy: record.introducedBy,
      connectedAt: record.connectedAt,
    }))
    .sort((a, b) => a.label.localeCompare(b.label)),
  // Unblocking goes by environment, so several keys blocked under one ID are one row.
  blocked: [
    ...new Map(
      state.refusals.flatMap(({ kind, environmentId, label, refusedAt }) =>
        kind === "blocked"
          ? [[environmentId, { environmentId, label, blockedAt: refusedAt }] as const]
          : [],
      ),
    ).values(),
  ],
});
