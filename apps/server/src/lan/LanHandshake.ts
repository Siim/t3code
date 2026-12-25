import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";

import {
  LAN_PROTOCOL_VERSION,
  type LanAskOpen,
  type LanAskOpened,
  type LanAskReveal,
} from "./LanProtocol.ts";

type Field = string | number | null;

/** Every field carries its type and byte length, so no two transcripts encode to the same bytes. */
const encodeFields = (fields: ReadonlyArray<Field>): Uint8Array =>
  Buffer.concat(
    fields.flatMap((field) => {
      const body = Buffer.from(field === null ? "" : String(field), "utf8");
      const head = Buffer.alloc(5);
      head.writeUInt8(field === null ? 0 : typeof field === "string" ? 1 : 2, 0);
      head.writeUInt32BE(body.byteLength, 1);
      return [head, body];
    }),
  );

const hashFields = (purpose: string, fields: ReadonlyArray<Field>) =>
  Digest.Digest.use((digest) =>
    digest.digest(
      Digest.sha256,
      encodeFields([`t3code/lan/v${LAN_PROTOCOL_VERSION}/${purpose}`, ...fields]),
    ),
  );

const openFields = (open: Omit<LanAskOpen, "commitment">): ReadonlyArray<Field> => [
  open.v,
  open.askId,
  open.environmentId,
  open.label,
  open.os,
  open.port,
  open.access,
  open.backAccess,
  open.members.length,
  ...open.members.flatMap((member) => [member.environmentId, member.label]),
];

/** Binds the asker to its request and to a key and nonce it has not shown yet. */
export const commitmentOf = (
  open: Omit<LanAskOpen, "commitment">,
  shown: { readonly publicKey: string; readonly nonce: string },
): Effect.Effect<string, never, Digest.Digest> =>
  hashFields("commitment", [...openFields(open), shown.publicKey, shown.nonce]).pipe(
    Effect.map(Base64Url.encode),
  );

/** Whether the key and nonce now shown are the ones the request committed to. */
export const commitmentHolds = (
  open: LanAskOpen,
  reveal: LanAskReveal,
): Effect.Effect<boolean, never, Digest.Digest> =>
  commitmentOf(open, reveal).pipe(
    Effect.map((commitment) => reveal.askId === open.askId && commitment === open.commitment),
  );

/**
 * The six digits both people compare. They stop a machine in between only if each `opened` gets a
 * fresh nonce and counts as a guess even when no reveal follows, because an attacker can compute
 * the code from `opened` and quietly start over until it fits. The asker takes one `opened` per ask.
 */
export const verificationCodeOf = (transcript: {
  readonly open: LanAskOpen;
  readonly opened: LanAskOpened;
  readonly reveal: LanAskReveal;
}): Effect.Effect<string, never, Digest.Digest> => {
  const { open, opened, reveal } = transcript;
  return hashFields("verification-code", [
    ...openFields(open),
    open.commitment,
    opened.v,
    opened.environmentId,
    opened.publicKey,
    opened.nonce,
    reveal.v,
    reveal.askId,
    reveal.publicKey,
    reveal.nonce,
  ]).pipe(
    Effect.map((hash) =>
      // 64 bits over a million codes: the most likely code gains less than one part in 10^13.
      (Buffer.from(hash).readBigUInt64BE(0) % 1_000_000n).toString().padStart(6, "0"),
    ),
  );
};
