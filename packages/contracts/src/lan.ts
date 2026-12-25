import * as Schema from "effect/Schema";

import { AuthMcpClientAccess } from "./auth.ts";
import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ExecutionEnvironmentPlatformOs } from "./environment.ts";

/** The most machines one ask may name, and one network may hold. */
export const LAN_MAX_MACHINES = 32;

/**
 * Another machine on the local network that runs T3 Code. Everything here is what that machine
 * says about itself, so it is a hint to show and never proof of who answers.
 */
export const LanMachine = Schema.Struct({
  /** Names the server running there; a restart there makes a new one. */
  id: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  os: ExecutionEnvironmentPlatformOs,
  /** Connected to this environment over the local network and answering, so not to be asked. */
  connected: Schema.Boolean,
});
export type LanMachine = typeof LanMachine.Type;

export const LanAskFailure = Schema.Literals([
  /** It stopped answering, or a firewall is in the way. */
  "unreachable",
  /** It already has as many open requests as it takes. */
  "busy",
  /** It takes no requests: its setting is off, its policy forbids links, or it blocked this one. */
  "refused",
  /** It runs a T3 Code version this one cannot connect to. */
  "incompatible",
  /** The key that answered is not the one the person confirmed. */
  "identity",
  /** Both sides agreed, but a link could not be made. */
  "link_failed",
]);
export type LanAskFailure = typeof LanAskFailure.Type;

export const LanAskStatus = Schema.Literals([
  /** Exchanging keys; there is no code yet. */
  "connecting",
  /** Its code is known, and nobody there has answered. */
  "waiting",
  /** It says someone allowed this. Only a person comparing the codes makes that true. */
  "allowed",
  "finishing",
  "connected",
  "declined",
  "expired",
  "failed",
]);
export type LanAskStatus = typeof LanAskStatus.Type;

/**
 * The computer already connected here under this environment ID, when this one has not proven to be
 * the same: finishing replaces that connection. Anyone on the network can claim an environment ID.
 */
const Replaces = Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString));

/** A request this environment sent. It stays listed after it ends until it is cancelled. */
export const LanAsk = Schema.Struct({
  id: TrimmedNonEmptyString,
  machineId: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  os: ExecutionEnvironmentPlatformOs,
  status: LanAskStatus,
  /** Six digits, the same ones the other machine shows. */
  code: Schema.NullOr(Schema.String),
  /** What agents here may do there, as asked and then as the other side allowed it. */
  access: AuthMcpClientAccess,
  /** What agents there may do here; null when the link is one-way. */
  backAccess: Schema.NullOr(AuthMcpClientAccess),
  failure: Schema.NullOr(LanAskFailure),
  replaces: Replaces,
  expiresAt: Schema.DateTimeUtc,
});
export type LanAsk = typeof LanAsk.Type;

/** A request another machine sent, for a person here to answer. */
export const LanRequest = Schema.Struct({
  id: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  os: ExecutionEnvironmentPlatformOs,
  address: Schema.String,
  code: Schema.String,
  /** `allowed` waits for the person at the other machine to confirm the code. */
  status: Schema.Literals(["pending", "allowed"]),
  /** What agents there would be able to do here. */
  access: AuthMcpClientAccess,
  /** What agents here would be able to do there; null when they offer nothing back. */
  backAccess: Schema.NullOr(AuthMcpClientAccess),
  /**
   * The other machines that allowing both ways may connect too: those asked together with this
   * one, and with full access both ways also those already connected to the asker like that.
   */
  members: Schema.Array(TrimmedNonEmptyString),
  replaces: Replaces,
  expiresAt: Schema.DateTimeUtc,
});
export type LanRequest = typeof LanRequest.Type;

/** A machine connected over the local network, on an encrypted channel both sides confirmed. */
export const LanPeer = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  os: ExecutionEnvironmentPlatformOs,
  /**
   * Its address on this environment's own loopback, which carries traffic into the encrypted
   * channel. Only something running on this machine can use it.
   */
  url: TrimmedNonEmptyString,
  reachable: Schema.Boolean,
  /** What agents here may do there; null when only that machine uses this one. */
  access: Schema.NullOr(AuthMcpClientAccess),
  /** What agents there may do here; null when only this machine uses that one. */
  granted: Schema.NullOr(AuthMcpClientAccess),
  /** The machine that introduced it, when nobody confirmed a code between these two. */
  introducedBy: Schema.NullOr(TrimmedNonEmptyString),
  connectedAt: Schema.DateTimeUtc,
});
export type LanPeer = typeof LanPeer.Type;

export const LanBlockedMachine = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  blockedAt: Schema.DateTimeUtc,
});
export type LanBlockedMachine = typeof LanBlockedMachine.Type;

export const LanDiscoveryStatus = Schema.Literals([
  "on",
  /** Switched off in this environment's settings. */
  "off",
  /** An administrator's policy forbids linked environments or remote clients. */
  "policy",
  /**
   * The system or the network refused multicast, and connected machines still work. Or the server
   * runs in WSL, a container or a Linux virtual machine: it stays off the network there, and they
   * do not work either.
   */
  "unavailable",
]);
export type LanDiscoveryStatus = typeof LanDiscoveryStatus.Type;

/** Everything a client shows about the local network, sent whole on every change. */
export const LanSnapshot = Schema.Struct({
  discovery: LanDiscoveryStatus,
  machines: Schema.Array(LanMachine),
  asks: Schema.Array(LanAsk),
  requests: Schema.Array(LanRequest),
  peers: Schema.Array(LanPeer),
  blocked: Schema.Array(LanBlockedMachine),
});
export type LanSnapshot = typeof LanSnapshot.Type;

export const LanAskInput = Schema.Struct({
  machineIds: Schema.NonEmptyArray(TrimmedNonEmptyString).check(
    Schema.isMaxLength(LAN_MAX_MACHINES),
  ),
  access: AuthMcpClientAccess,
  backAccess: Schema.NullOr(AuthMcpClientAccess),
});
export type LanAskInput = typeof LanAskInput.Type;

const LanAskIds = Schema.NonEmptyArray(TrimmedNonEmptyString).check(
  Schema.isMaxLength(LAN_MAX_MACHINES),
);

/** The person compared each ask's code with the one on that machine, and they match. */
export const LanFinishInput = Schema.Struct({ askIds: LanAskIds });
export type LanFinishInput = typeof LanFinishInput.Type;

/** Withdraws open asks and clears ended ones from the list. */
export const LanCancelInput = Schema.Struct({ askIds: LanAskIds });
export type LanCancelInput = typeof LanCancelInput.Type;

export const LanAnswerInput = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  answer: Schema.Union([
    Schema.Struct({
      type: Schema.Literal("allow"),
      access: AuthMcpClientAccess,
      /** At most what they offered; null to take nothing back. */
      backAccess: Schema.NullOr(AuthMcpClientAccess),
    }),
    Schema.Struct({ type: Schema.Literal("decline") }),
    /** Declines, disconnects it, and takes no more requests from its key until it is unblocked. */
    Schema.Struct({ type: Schema.Literal("block") }),
  ]),
});
export type LanAnswerInput = typeof LanAnswerInput.Type;

export const LanUnblockInput = Schema.Struct({ environmentId: EnvironmentId });
export type LanUnblockInput = typeof LanUnblockInput.Type;

/**
 * Disconnects a machine: ends the links and sessions in both directions. Only a person who confirms
 * a code connects it again, whatever other machines say.
 */
export const LanForgetInput = Schema.Struct({ environmentId: EnvironmentId });
export type LanForgetInput = typeof LanForgetInput.Type;

const LAN_ERROR_MESSAGES = {
  disabled: "Connecting over the local network is off here.",
  not_found: "That machine or request is no longer there.",
  expired: "That request expired. Ask again.",
  not_allowed: "The other machine has not allowed this yet.",
  storage: "Local network connections could not be read or saved here. The server log has details.",
} as const;

export const LanErrorReason = Schema.Literals(
  Object.keys(LAN_ERROR_MESSAGES) as Array<keyof typeof LAN_ERROR_MESSAGES>,
);
export type LanErrorReason = typeof LanErrorReason.Type;

/** Why a call was refused. How a single ask ended is on the ask, not here. */
export class LanError extends Schema.TaggedError<LanError>()("LanError", {
  reason: LanErrorReason,
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return LAN_ERROR_MESSAGES[this.reason];
  }
}
