// oxlint-disable effecttsgo/node-builtin-import -- Effect cannot write certificates, and Node hands over sockets synchronously.
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import * as Effect from "effect/Effect";

import * as ServerSecretStore from "./auth/ServerSecretStore.ts";

const hex = (...parts: ReadonlyArray<string>) => Buffer.from(parts.join(""), "hex");
/** PKCS#8 for a P-256 private key, up to its 32 bytes. */
const PRIVATE_KEY_START = hex(
  "3041020100301306072a8648ce3d020106082a8648ce3d030107042730250201010420",
);
const ECDSA_SHA256 = "300a06082a8648ce3d040302";
/** An X.509 certificate, up to the 33 bytes of its compressed P-256 public key. */
const CERTIFICATE_START = hex(
  `30818e3075a003020102020101${ECDSA_SHA256}`, // Version 3, serial number 1.
  "3000", // No names: peers go by the key alone.
  "3020170d3030303130313030303030305a180f39393939313233313233353935395a", // 2000 to 9999.
  "30003039301306072a8648ce3d020106082a8648ce3d030107032200",
);
/** A blank signature. TLS proves the key, and nothing checks how a trusted certificate is signed. */
const CERTIFICATE_END = hex(ECDSA_SHA256, "0309003006020101020101");

/**
 * Always the same for one key, so a peer can make the only certificate it trusts from the pin.
 * Peers compare every byte: changing one breaks the links that exist.
 */
const certificateOf = (pin: string) =>
  new NodeCrypto.X509Certificate(
    Buffer.concat([CERTIFICATE_START, Buffer.from(pin, "base64url"), CERTIFICATE_END]),
  ).toString();

/** TLS options that accept only the holder of the key `pin`, whatever else the system trusts. */
export const trustOnly = (pin: string) => ({
  ca: certificateOf(pin),
  checkServerIdentity: () => undefined,
  // Said outright, as NODE_TLS_REJECT_UNAUTHORIZED=0 changes the default.
  rejectUnauthorized: true,
});

/** The key `secret` makes. Its pin is the public key itself. */
export const identityFrom = (secret: Uint8Array) => {
  const scalar = Buffer.from(secret);
  // Keeps it below the order of the curve.
  scalar[0]! &= 0x7f;
  const encoded = Buffer.concat([PRIVATE_KEY_START, scalar]);
  const key = NodeCrypto.createPrivateKey({ key: encoded, format: "der", type: "pkcs8" });
  const curve = NodeCrypto.createECDH("prime256v1");
  curve.setPrivateKey(scalar);
  const pin = curve.getPublicKey("base64url", "compressed");
  return { key: key.export({ type: "pkcs8", format: "pem" }), cert: certificateOf(pin), pin };
};

/** This server's own key, with a certificate for it. Undefined when the key cannot be used. */
export const loadIdentity = ServerSecretStore.ServerSecretStore.pipe(
  Effect.flatMap((secrets) => secrets.getOrCreateRandom("connection-key", 32)),
  Effect.map(identityFrom),
  Effect.catchCause((cause) =>
    Effect.logWarning("Other machines cannot link to this server's http address without its key", {
      cause,
    }).pipe(Effect.as(undefined)),
  ),
  Effect.withSpan("encryptedConnections.loadIdentity"),
);

/** A pairing code that also names this server's key, for linking to it where only that key counts. */
export const linkCode = (code: string) =>
  loadIdentity.pipe(Effect.map((identity) => (identity ? `${code}.${identity.pin}` : code)));

/** Makes `server` take TLS too, on the port and connections it already has. */
export function acceptEncryptedConnections(
  server: NodeHttp.Server,
  { key, cert }: ReturnType<typeof identityFrom>,
) {
  // Node's own listener would read the TLS bytes, so it comes off and gets every socket from here.
  // Emitting `connection` again instead would bring a decrypted socket back here, and nest TLS.
  const serveHttp = server.listeners("connection")[0] as (socket: NodeNet.Socket) => void;
  server.off("connection", serveHttp);
  const secure = NodeTls.createServer(
    { key, cert, minVersion: "TLSv1.3", handshakeTimeout: 10_000 },
    (socket) => serveHttp.call(server, socket),
  );
  // Node reports a failed or late handshake here and leaves the socket open.
  secure.on("tlsClientError", (_error, socket) => socket.destroy());
  server.on("connection", (socket) => {
    const drop = () => socket.destroy();
    // Nothing else handles a reset before Node's listener has the socket, and it would end the process.
    socket.on("error", drop);
    socket.setTimeout(server.headersTimeout, drop);
    socket.once("readable", () => {
      socket.setTimeout(0, drop);
      const first: Buffer | null = socket.read(1);
      if (first === null) return drop();
      socket.unshift(first);
      const isTlsHandshake = first[0] === 0x16;
      if (!isTlsHandshake) return serveHttp.call(server, socket);
      socket.allowHalfOpen = false;
      secure.emit("connection", socket);
    });
  });
}
