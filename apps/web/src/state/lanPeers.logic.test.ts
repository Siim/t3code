import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
  connectionRouteId,
  connectionRoutes,
  entryWithRoutes,
  RelayConnectionTarget,
  routeHttpBaseUrl,
  routesAfterRemoving,
  SshConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LanPeer } from "@t3tools/contracts/lan";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import {
  type AdoptedLanPeer,
  lanDisconnectLoss,
  lanRouteAt,
  nextLanPeerStep,
  noteLanPeers,
} from "./lanPeers.logic";

const studio = EnvironmentId.make("environment-studio");
const CONNECTED_AT = Date.parse("2026-12-25T12:00:00Z");
const LAN = "http://127.0.0.1:4100";
const LAN_ID = `bearer:${studio}:${LAN}`;

const peer = (parts: Partial<LanPeer> = {}): LanPeer => ({
  environmentId: studio,
  label: "Studio",
  os: "darwin",
  url: LAN,
  reachable: true,
  access: "full-access",
  granted: "full-access",
  introducedBy: null,
  connectedAt: DateTime.makeUnsafe(CONNECTED_AT),
  ...parts,
});
const anew = (url = LAN) => peer({ url, connectedAt: DateTime.makeUnsafe(CONNECTED_AT + 60_000) });

const direct = (
  url: string,
  parts: { readonly connectionId?: string; readonly learned?: true } = {},
): ConnectionRoute => {
  const { connectionId = `bearer:${studio}:${url}`, ...rest } = parts;
  const route = { environmentId: studio, label: "Studio", connectionId };
  return {
    target: new BearerConnectionTarget(route),
    profile: Option.some(
      new BearerConnectionProfile({ ...route, httpBaseUrl: `${url}/`, wsBaseUrl: url, ...rest }),
    ),
  };
};
const relay: ConnectionRoute = {
  target: new RelayConnectionTarget({ environmentId: studio, label: "Studio" }),
  profile: Option.none(),
};
const ssh: ConnectionRoute = {
  target: new SshConnectionTarget({ environmentId: studio, label: "Studio", connectionId: "ssh" }),
  profile: Option.none(),
};
const savedOver = (first: ConnectionRoute, ...others: Array<ConnectionRoute>) =>
  entryWithRoutes({ ...first, enabled: true }, [first, ...others]);

const added: AdoptedLanPeer = { connectedAt: CONNECTED_AT, added: true, url: LAN };

const step = (input: {
  readonly peers?: ReadonlyArray<LanPeer>;
  readonly loaded?: boolean;
  readonly entry?: ConnectionCatalogEntry | undefined;
  readonly known?: AdoptedLanPeer | undefined;
}) =>
  nextLanPeerStep({
    environmentId: studio,
    snapshot: input.loaded === false ? null : { peers: input.peers ?? [] },
    entry: input.entry,
    known: input.known,
  });

/** What the app does after its record is brought up to date, as on every snapshot. */
const stepAfterNoting = (
  current: LanPeer,
  entry: ConnectionCatalogEntry | undefined,
  known?: AdoptedLanPeer,
) => {
  const noted = noteLanPeers({
    peers: [current],
    saved: new Map(entry === undefined ? [] : [[studio, entry]]),
    adopted: known === undefined ? {} : { [studio]: known },
  })[studio];
  return { noted, step: step({ peers: [current], entry, known: noted }) };
};

describe("a disconnected computer", () => {
  /** The routes left once the step is done, as the registry decides them; none ends the entry. */
  const left = (entry: ConnectionCatalogEntry) => {
    const next = step({ entry, known: added });
    const route = next.type === "drop" ? lanRouteAt(entry, next.url) : undefined;
    return route === undefined
      ? "untouched"
      : routesAfterRemoving(connectionRoutes(entry), connectionRouteId(route.target));
  };

  it("leaves the app only when nothing but its LAN route led there", () => {
    const lan = direct(LAN);
    expect(left(savedOver(lan))).toEqual([]);
    // Signs in with the LAN route's own credential, so it is no way in of its own.
    const learned = direct("https://studio.tail1234.ts.net", {
      connectionId: `learned:${studio}:https://studio.tail1234.ts.net@${LAN_ID}`,
      learned: true,
    });
    expect(left(savedOver(lan, learned))).toEqual([]);

    const typed = direct("http://192.168.1.20:3773");
    const tailscale = direct("http://100.101.102.103:3773");
    const tunnel = direct("http://127.0.0.1:9000");
    for (const own of [relay, ssh, typed, tailscale, tunnel]) {
      expect(left(savedOver(lan, own))).toEqual([own]);
      expect(left(savedOver(own, lan))).toEqual([own]);
      expect(left(savedOver(own))).toBe("untouched");
    }
  });

  it("is not taken from a missing report, or while it only does not answer", () => {
    const entry = savedOver(direct(LAN));
    expect(step({ entry, known: added }).type).toBe("drop");
    expect(step({ entry, known: added, loaded: false }).type).toBe("none");
    expect(step({ entry, known: added, peers: [peer({ reachable: false })] }).type).toBe("none");
  });

  it("stays once it was kept for unsent drafts, until it is connected anew", () => {
    const entry = savedOver(direct(LAN));
    const kept = { ...added, kept: true };
    expect(step({ entry, known: kept }).type).toBe("none");
    const again = stepAfterNoting(anew(), entry, kept);
    expect(again.step.type).toBe("pair");
    expect(step({ entry, known: again.noted }).type).toBe("drop");
  });

  it("is said to be lost only when nothing but its LAN route leads there", () => {
    const loss = (entry: ConnectionCatalogEntry | undefined, hasUnsentDrafts: boolean) =>
      lanDisconnectLoss({ entry, known: added, hasUnsentDrafts });
    expect(loss(savedOver(direct(LAN)), false)).toBe("removed");
    expect(loss(savedOver(direct(LAN)), true)).toBe("kept");
    expect(loss(savedOver(direct(LAN), relay), true)).toBe("none");
    expect(loss(undefined, true)).toBe("none");
  });

  it("keeps an environment this app did not add over the local network", () => {
    const entry = savedOver(direct(LAN));
    expect(step({ entry }).type).toBe("none");
    expect(step({ entry, known: { ...added, added: false, url: null } }).type).toBe("none");
    // Not loopback, so not a LAN route, whatever was recorded.
    const url = "https://studio.example.com";
    expect(step({ entry: savedOver(direct(url)), known: { ...added, url } }).type).toBe("none");
  });
});

describe("a connected computer", () => {
  it("is paired again when it was connected anew, in place of the old LAN route", () => {
    const entry = savedOver(direct(LAN));
    expect(stepAfterNoting(peer(), entry, added).step.type).toBe("none");
    expect(stepAfterNoting(anew(), entry, added).step).toMatchObject({
      type: "pair",
      staleUrl: null,
    });
    const moved = "http://127.0.0.1:4200";
    expect(stepAfterNoting(anew(moved), entry, added).step).toMatchObject({
      type: "pair",
      staleUrl: LAN,
    });
  });

  it("gains the LAN route beside the others once, and not while it is switched off", () => {
    const entry = savedOver(relay);
    const first = stepAfterNoting(peer(), entry);
    expect(first.step).toMatchObject({ type: "pair", staleUrl: null });
    expect(stepAfterNoting(peer(), savedOver(direct(LAN), relay), added).step.type).toBe("none");
    // The person removed only that route.
    expect(stepAfterNoting(peer(), entry, added).step.type).toBe("none");
    expect(stepAfterNoting(peer(), { ...entry, enabled: false }).step.type).toBe("none");
    expect(stepAfterNoting(peer({ access: "auto" }), entry).step.type).toBe("none");
  });

  it("stays removed by hand until it is connected anew", () => {
    expect(stepAfterNoting(peer(), undefined).step.type).toBe("pair");
    expect(stepAfterNoting(peer(), undefined, added).step.type).toBe("none");
    expect(stepAfterNoting(anew(), undefined, added).step.type).toBe("pair");

    // Removed before its LAN route could be added: the first time, and after connecting anew.
    const waiting = stepAfterNoting(peer({ reachable: false }), savedOver(relay)).noted;
    expect(stepAfterNoting(peer(), undefined, waiting).step.type).toBe("none");
    const again = stepAfterNoting(anew(), savedOver(direct(LAN)), added).noted;
    expect(stepAfterNoting(anew(), undefined, again).step.type).toBe("none");
  });

  it("moves only the address this app got from the local network, never the person's own", () => {
    const moved = peer({ url: "http://127.0.0.1:4200" });
    const after = (...[first, ...others]: [ConnectionRoute, ...Array<ConnectionRoute>]) =>
      step({ peers: [moved], entry: savedOver(first, ...others), known: added }).type;

    expect(after(direct(LAN))).toBe("move");
    expect(after(direct("http://127.0.0.1:9000"))).toBe("none");
    expect(after(direct("https://studio.example.com"))).toBe("none");
    // The person put their own address first, which is the one a move would replace.
    const own = direct("https://studio.example.com");
    expect(routeHttpBaseUrl(own)).toBe("https://studio.example.com/");
    expect(after(own, direct(LAN))).toBe("pair");
  });
});
