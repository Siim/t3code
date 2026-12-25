import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LanAsk, LanRequest, LanSnapshot } from "@t3tools/contracts/lan";
import * as DateTime from "effect/DateTime";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { deadlineStore } from "./clock.ts";
import {
  allowLanRequest,
  finishableAskIds,
  lanAccessUpTo,
  lanAllowArmsAt,
  lanRequestKey,
  type PendingLanRequest,
  pendingLanRequests,
  shownLanRequest,
} from "./lanNetwork.ts";

const NOW = Date.parse("2026-12-25T12:00:00Z");
const at = (offsetMs: number) => DateTime.makeUnsafe(NOW + offsetMs);

const snapshot = (parts: Partial<LanSnapshot>): LanSnapshot => ({
  discovery: "on",
  machines: [],
  asks: [],
  requests: [],
  peers: [],
  blocked: [],
  ...parts,
});

const request = (id: string, expiresInMs: number, parts: Partial<LanRequest> = {}): LanRequest => ({
  id,
  environmentId: EnvironmentId.make(`environment-${id}`),
  label: id,
  os: "linux",
  address: "192.168.1.20",
  code: "482913",
  status: "pending",
  access: "full-access",
  backAccess: null,
  members: [],
  expiresAt: at(expiresInMs),
  ...parts,
});

describe("pendingLanRequests", () => {
  const row = (name: string, requests: ReadonlyArray<LanRequest> | null) => ({
    environmentId: EnvironmentId.make(`environment-${name}`),
    environmentLabel: name,
    snapshot: requests === null ? null : snapshot({ requests }),
  });

  it("lists unanswered requests of every environment, oldest first, without expired ones", () => {
    const pending = pendingLanRequests(
      [
        row("laptop", [
          request("newest", 90_000),
          request("expired", 0),
          request("answered", 10_000, { status: "allowed" }),
        ]),
        row("offline", null),
        row("desktop", [request("oldest", 30_000), request("middle", 60_000)]),
      ],
      NOW,
    );
    expect(pending.map((entry) => [entry.environmentLabel, entry.request.id])).toEqual([
      ["desktop", "oldest"],
      ["desktop", "middle"],
      ["laptop", "newest"],
    ]);
  });
});

describe("finishableAskIds", () => {
  it("takes only asks someone allowed, so no other code can be confirmed", () => {
    const statuses: ReadonlyArray<LanAsk["status"]> = [
      "connecting",
      "waiting",
      "allowed",
      "finishing",
      "connected",
      "declined",
      "expired",
      "failed",
    ];
    const asks = statuses.map((status): LanAsk => ({
      id: `ask-${status}`,
      machineId: `machine-${status}`,
      environmentId: EnvironmentId.make(`environment-${status}`),
      label: status,
      os: "linux",
      status,
      code: "482913",
      access: "full-access",
      backAccess: null,
      failure: null,
      expiresAt: at(60_000),
    }));
    expect(finishableAskIds(snapshot({ asks }))).toEqual(["ask-allowed"]);
  });
});

describe("shownLanRequest", () => {
  const none: ReadonlySet<string> = new Set();
  const pending = (id: string, code = "482913"): PendingLanRequest => ({
    environmentId: EnvironmentId.make("office-pc"),
    environmentLabel: "Office PC",
    request: request(id, 60_000, { code }),
  });

  it("stays on the request being read when another one sorts before it", () => {
    const reading = pending("reading");
    const older = pending("older");
    const key = lanRequestKey(reading);
    expect(shownLanRequest([older, reading], none, key)).toBe(reading);
    // Once it ends, the next one is a new question.
    expect(shownLanRequest([older], none, key)).toBe(older);
  });

  it("keeps a closed request closed, but not one that comes back with another code", () => {
    const closed = pending("mac");
    const hidden = new Set([lanRequestKey(closed)]);
    expect(shownLanRequest([closed], hidden, null)).toBeNull();
    const again = pending("mac", "117604");
    expect(shownLanRequest([again], hidden, null)).toBe(again);
  });
});

describe("answering a request", () => {
  afterEach(() => void vi.useRealTimers());

  it("may lower the access it asks for, never raise it", () => {
    expect(lanAccessUpTo("auto-accept-edits")).toEqual([
      "read-only",
      "approval-required",
      "auto-accept-edits",
    ]);
    const asked = request("mac", 60_000, { access: "auto", backAccess: "auto" });
    const allowed = (access: LanRequest["access"], bothWays = true) =>
      allowLanRequest(asked, { access, bothWays });
    expect(allowed("read-only")).toMatchObject({ access: "read-only", backAccess: "auto" });
    expect(allowed("full-access")).toMatchObject({ access: "auto", backAccess: "auto" });
    expect(allowed("auto", false)).toMatchObject({ access: "auto", backAccess: null });
  });

  it("takes no answer when the request appears, so a double tap never answers the next one", () => {
    vi.useFakeTimers({ now: NOW });
    const armed = deadlineStore(lanAllowArmsAt());
    expect(armed.getSnapshot()).toBe(false);
    vi.advanceTimersByTime(500);
    expect(armed.getSnapshot()).toBe(false);
    vi.advanceTimersByTime(500);
    expect(armed.getSnapshot()).toBe(true);
  });
});
