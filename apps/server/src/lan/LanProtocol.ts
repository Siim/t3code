import { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { EnvironmentId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import { LAN_MAX_MACHINES } from "@t3tools/contracts/lan";
import * as Schema from "effect/Schema";

export const LAN_PROTOCOL_VERSION = 1;

/** UDP for beacons, and TCP when it is free; a second server on the machine takes another. */
export const LAN_PORT = 41773;

/** In 239.255.0.0/16, which routers keep inside the site. */
export const LAN_MULTICAST_GROUP = "239.255.65.3";

/** Open to anyone on the network, over plain HTTP. */
export const LAN_PATHS = {
  hello: "/lan/v1/hello",
  ask: "/lan/v1/ask",
  reveal: "/lan/v1/reveal",
  status: "/lan/v1/status",
  withdraw: "/lan/v1/withdraw",
} as const;

/** Only on a connection that a paired machine's key authenticated. */
export const LAN_CONTROL_PATHS = {
  agreed: "/control/v1/agreed",
  complete: "/control/v1/complete",
  introduce: "/control/v1/introduce",
  link: "/control/v1/link",
  ping: "/control/v1/ping",
  forget: "/control/v1/forget",
} as const;

const Label = TrimmedNonEmptyString.check(Schema.isMaxLength(120));
const Id = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
/** 32 bytes as unpadded base64url. */
const Bytes32 = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/));

const Version = Schema.Literal(LAN_PROTOCOL_VERSION);

export const LanMember = Schema.Struct({ environmentId: EnvironmentId, label: Label });

/** `GET /lan/v1/hello`: what a machine says about itself to anyone on the network. */
export const LanHello = Schema.Struct({
  v: Version,
  id: Id,
  environmentId: EnvironmentId,
  label: Label,
  os: ExecutionEnvironmentPlatformOs,
  /** Only for leaving out one that is blocked here. */
  publicKey: Bytes32,
});
export type LanHello = typeof LanHello.Type;

/**
 * `POST /lan/v1/ask`, the first of two steps. The asker is bound to a key and a nonce it has not
 * shown yet, so nobody in between can pick theirs until the codes on both screens agree.
 */
export const LanAskOpen = Schema.Struct({
  v: Version,
  askId: Id,
  commitment: Bytes32,
  environmentId: EnvironmentId,
  label: Label,
  os: ExecutionEnvironmentPlatformOs,
  /** The asker's own LAN port, for calling it back. */
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
  access: AuthMcpClientAccess,
  backAccess: Schema.NullOr(AuthMcpClientAccess),
  members: Schema.Array(LanMember).check(Schema.isMaxLength(LAN_MAX_MACHINES)),
});
export type LanAskOpen = typeof LanAskOpen.Type;

export const LanAskOpened = Schema.Struct({
  v: Version,
  environmentId: EnvironmentId,
  publicKey: Bytes32,
  nonce: Bytes32,
});
export type LanAskOpened = typeof LanAskOpened.Type;

/** `POST /lan/v1/reveal`: shows the committed key. Both sides can compute the code from here. */
export const LanAskReveal = Schema.Struct({
  v: Version,
  askId: Id,
  publicKey: Bytes32,
  nonce: Bytes32,
});
export type LanAskReveal = typeof LanAskReveal.Type;

/**
 * `POST /lan/v1/status` with an ask's id. Anyone could forge the answer, so it only drives what
 * the asker shows; `complete` on the authenticated channel is what counts.
 */
export const LanAskStatusQuery = Schema.Struct({ v: Version, askId: Id });
export const LanAskStatusReply = Schema.Struct({
  v: Version,
  status: Schema.Literals(["waiting", "allowed", "declined", "expired"]),
});
export type LanAskStatusReply = typeof LanAskStatusReply.Type;

/**
 * `POST /lan/v1/withdraw`: the asker cancelled, which frees its one slot there. Whoever saw the id
 * can send it too, and gains only that the asker has to ask again.
 */
export const LanAskWithdraw = Schema.Struct({ v: Version, askId: Id });

/** `POST /control/v1/complete`: the asker's person confirmed the code. Each side hands over a link code. */
export const LanComplete = Schema.Struct({
  v: Version,
  askId: Id,
  /** Links the other machine back to the asker, at the access both agreed on. */
  linkCode: Schema.NullOr(Schema.String),
});
export type LanComplete = typeof LanComplete.Type;

export const LanCompleted = Schema.Struct({
  v: Version,
  linkCode: Schema.String,
  access: AuthMcpClientAccess,
  backAccess: Schema.NullOr(AuthMcpClientAccess),
});
export type LanCompleted = typeof LanCompleted.Type;

/**
 * `POST /control/v1/agreed`, sent before `complete`: what the other side allowed, so the asker
 * mints a code for exactly that.
 */
export const LanAgreedQuery = Schema.Struct({ v: Version, askId: Id });
export const LanAgreed = Schema.Struct({
  v: Version,
  access: AuthMcpClientAccess,
  backAccess: Schema.NullOr(AuthMcpClientAccess),
});
export type LanAgreed = typeof LanAgreed.Type;

export const LanIntroducedMachine = Schema.Struct({
  environmentId: EnvironmentId,
  label: Label,
  os: ExecutionEnvironmentPlatformOs,
  publicKey: Bytes32,
  address: Schema.String.check(Schema.isMaxLength(64)),
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
  /** What the receiver may do on this machine, and it on the receiver. */
  access: AuthMcpClientAccess,
});
export type LanIntroducedMachine = typeof LanIntroducedMachine.Type;

/**
 * `POST /control/v1/introduce`: a connected machine vouches for another. One with full access both
 * ways may vouch for any machine. Any other may do so only for a machine that its request `askId`
 * named, once a person allowed that request both ways, and at no more access than they allowed.
 * Neither may for a name that is in use, or for a machine that a person there turned away.
 */
export const LanIntroduce = Schema.Struct({
  v: Version,
  askId: Id,
  machine: LanIntroducedMachine,
});
export type LanIntroduce = typeof LanIntroduce.Type;

/**
 * `POST /control/v1/link`, between two introduced machines, sent by the one whose environment ID
 * sorts first. The answer has the same shape, so one call hands over both codes.
 */
export const LanLinkOffer = Schema.Struct({
  v: Version,
  linkCode: Schema.String,
  access: AuthMcpClientAccess,
});
export type LanLinkOffer = typeof LanLinkOffer.Type;

/**
 * `POST /control/v1/ping`, and its answer: the sender still holds the key, and this is where it
 * listens. The address is the one the connection came from.
 */
export const LanPing = Schema.Struct({
  v: Version,
  label: Label,
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
});
export type LanPing = typeof LanPing.Type;

/** `POST /control/v1/forget`: the sender disconnected; the receiver ends its side too. */
export const LanForgotten = Schema.Struct({ v: Version });

export const LanAcknowledged = Schema.Struct({ v: Version });
