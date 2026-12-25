import * as Context from "effect/Context";
import * as Kdf from "effect/crypto/Kdf";
import * as KeyAgreement from "effect/crypto/KeyAgreement";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

const PRIVATE_KEY_SECRET = "lan-x25519-private-key";
const CHANNEL_KEY_LABEL = "t3code/lan/v1/channel-key";
const KEY_BYTES = 32;

export class LanIdentityError extends Schema.TaggedError<LanIdentityError>()("LanIdentityError", {
  operation: Schema.Literals(["load", "derive"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.operation === "load"
      ? "This environment's local network key could not be loaded."
      : "No shared key could be derived with that machine's key.";
  }
}

/**
 * This environment's long-lived X25519 key for the local network. Two machines that hold each
 * other's confirmed public key derive the same secret, so nothing secret crosses the network and
 * a machine can vouch for another by passing on its public key.
 */
export class LanIdentity extends Context.Service<
  LanIdentity,
  {
    /** 32 bytes as unpadded base64url. */
    readonly publicKey: Effect.Effect<string, LanIdentityError>;
    /** The 32-byte channel key shared with the holder of `publicKey`. */
    readonly sharedKey: (publicKey: string) => Effect.Effect<Uint8Array, LanIdentityError>;
  }
>()("t3/lan/LanIdentity") {}

interface OwnKey {
  readonly privateKey: KeyAgreement.PrivateKey<KeyAgreement.X25519>;
  readonly publicKeyBytes: Uint8Array;
}

const loadError = (cause: unknown) => new LanIdentityError({ operation: "load", cause });
const deriveError = (cause: unknown) => new LanIdentityError({ operation: "derive", cause });

/** X25519 ignores the top bit, and base64url the last two, so only one spelling of a key is taken. */
const decodePeerKey = (publicKey: string) =>
  Effect.fromResult(Base64Url.decode(publicKey)).pipe(
    Effect.mapError(deriveError),
    Effect.filterOrFail(
      (bytes) =>
        bytes.byteLength === KEY_BYTES &&
        (bytes[KEY_BYTES - 1]! & 0x80) === 0 &&
        Base64Url.encode(bytes) === publicKey,
      () => deriveError("The public key is malformed."),
    ),
  );

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const keyAgreement = yield* KeyAgreement.KeyAgreement;
  const kdf = yield* Kdf.Kdf;

  // Loaded on first use, so a damaged key fails local network calls and not server startup.
  let loaded: OwnKey | undefined;
  const ownKey = Effect.gen(function* () {
    if (loaded !== undefined) return loaded;
    // Any 32 random bytes are an X25519 private key, and the store settles concurrent creation.
    const bytes = yield* secrets.getOrCreateRandom(PRIVATE_KEY_SECRET, KEY_BYTES);
    const privateKey = yield* KeyAgreement.privateKey(KeyAgreement.x25519, bytes);
    const publicKey = yield* keyAgreement.publicKeyOf(privateKey);
    loaded = { privateKey, publicKeyBytes: yield* KeyAgreement.toBytes(publicKey) };
    return loaded;
  }).pipe(Effect.mapError(loadError));

  const sharedKey = Effect.fn("LanIdentity.sharedKey")(function* (publicKey: string) {
    const own = yield* ownKey;
    const peerBytes = yield* decodePeerKey(publicKey);
    const order = Buffer.compare(own.publicKeyBytes, peerBytes);
    if (order === 0) {
      return yield* deriveError("The public key is this environment's own.");
    }
    const [first, second] =
      order < 0 ? [own.publicKeyBytes, peerBytes] : [peerBytes, own.publicKeyBytes];
    return yield* KeyAgreement.publicKey(KeyAgreement.x25519, peerBytes).pipe(
      // Fails for a low-order key, whose secret would be all zeros.
      Effect.flatMap((peerKey) => keyAgreement.deriveSharedSecret(own.privateKey, peerKey)),
      Effect.flatMap((secret) =>
        kdf.derive(Kdf.hkdfSha256, secret, {
          salt: new Uint8Array(),
          info: Buffer.concat([Buffer.from(CHANNEL_KEY_LABEL, "utf8"), first, second]),
          length: KEY_BYTES,
        }),
      ),
      Effect.mapError(deriveError),
    );
  });

  return LanIdentity.of({
    publicKey: ownKey.pipe(Effect.map((own) => Base64Url.encode(own.publicKeyBytes))),
    sharedKey,
  });
});

export const layer = Layer.effect(LanIdentity, make);
