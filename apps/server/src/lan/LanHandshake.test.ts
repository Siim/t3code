import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { commitmentHolds, commitmentOf, verificationCodeOf } from "./LanHandshake.ts";
import * as LanIdentity from "./LanIdentity.ts";
import type { LanAskOpen, LanAskOpened, LanAskReveal } from "./LanProtocol.ts";

const fromHex = (hex: string) => Result.getOrThrow(Hex.decode(hex));

// The key pairs of RFC 7748, section 6.1.
const ALICE_PRIVATE = "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a";
const ALICE_PUBLIC = "hSDwCYkwp1R0i33ctD73Wg2_Og0mOBr066SpjqqbTmo";
const BOB_PRIVATE = "5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb";
const BOB_PUBLIC = "3p7bfXt9wbTTW2HC7OQ1Nz-DQ8hbeGdNrfx-FG-IK08";

const layerSecrets = () =>
  ServerSecretStore.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-lan-identity-test-" })),
  );

/** `local` builds it anew each time, as another process would. The key is read while the store exists. */
const loadIdentity = LanIdentity.LanIdentity.pipe(
  Effect.tap((loaded) => loaded.publicKey),
  Effect.provide(LanIdentity.layer, { local: true }),
);

const identity = (privateKey: string) =>
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    yield* secrets.set("lan-x25519-private-key", fromHex(privateKey));
    return yield* loadIdentity;
  }).pipe(Effect.provide(layerSecrets()));

const open: LanAskOpen = {
  v: 1,
  askId: "ask-1",
  commitment: "ZcEZd_s0l_H7aa5A4s7g2lZB0IzXIb-jczv7FYceUPc",
  environmentId: EnvironmentId.make("environment-a"),
  label: "MacBook Pro",
  os: "darwin",
  port: 41773,
  access: "full-access",
  backAccess: "read-only",
  members: [
    { environmentId: EnvironmentId.make("environment-c"), label: "Mac mini" },
    { environmentId: EnvironmentId.make("environment-d"), label: "Büro" },
  ],
};
const opened: LanAskOpened = {
  v: 1,
  environmentId: EnvironmentId.make("environment-b"),
  publicKey: BOB_PUBLIC,
  nonce: "IiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiI",
};
const reveal: LanAskReveal = {
  v: 1,
  askId: "ask-1",
  publicKey: ALICE_PUBLIC,
  nonce: "ERERERERERERERERERERERERERERERERERERERERERE",
};

// Mapped over the schema's keys, so a field added to the protocol has to be added here too.
type Changes<T> = { readonly [K in keyof T]-?: ReadonlyArray<T[K]> };
const OTHER_VERSION = 2 as 1;
const OTHER_BYTES = "MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM";

const openChanges: Changes<Omit<LanAskOpen, "commitment">> = {
  v: [OTHER_VERSION],
  askId: ["ask-2"],
  environmentId: [EnvironmentId.make("environment-x")],
  label: ["MacBook Air"],
  os: ["linux"],
  port: [41774],
  access: ["read-only"],
  backAccess: ["full-access", null],
  members: [
    [],
    open.members.slice(0, 1),
    open.members.toReversed(),
    open.members.map((member) => ({ ...member, label: "Mac mini" })),
    open.members.map((member) => ({ ...member, environmentId: EnvironmentId.make("other") })),
  ],
};
const openedChanges: Changes<LanAskOpened> = {
  v: [OTHER_VERSION],
  environmentId: [EnvironmentId.make("environment-x")],
  publicKey: [OTHER_BYTES],
  nonce: [OTHER_BYTES],
};
const revealChanges: Changes<LanAskReveal> = {
  v: [OTHER_VERSION],
  askId: ["ask-2"],
  publicKey: [OTHER_BYTES],
  nonce: [OTHER_BYTES],
};

const variantsOf = <T extends object>(base: T, changes: Partial<Changes<T>>): ReadonlyArray<T> =>
  Object.entries<ReadonlyArray<unknown> | undefined>(changes).flatMap(([key, values]) =>
    (values ?? []).map((value) => ({ ...base, [key]: value })),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("LAN pairing crypto", (it) => {
  // Computed outside this codebase. A change here breaks pairing with every released version.
  it.effect("matches the known answers for protocol version 1", () =>
    Effect.gen(function* () {
      const alice = yield* identity(ALICE_PRIVATE);
      const bob = yield* identity(BOB_PRIVATE);
      const channelKey = "6b8875780e3a6f4700cf952d86b7f43aeb0036faff1bce741233bc6f5c4cec2a";

      assert.strictEqual(yield* alice.publicKey, ALICE_PUBLIC);
      assert.strictEqual(yield* bob.publicKey, BOB_PUBLIC);
      assert.strictEqual(Hex.encode(yield* alice.sharedKey(BOB_PUBLIC)), channelKey);
      assert.strictEqual(Hex.encode(yield* bob.sharedKey(ALICE_PUBLIC)), channelKey);
      assert.strictEqual(yield* commitmentOf(open, reveal), open.commitment);
      assert.strictEqual(yield* verificationCodeOf({ open, opened, reveal }), "862176");
    }),
  );

  it.effect("creates one lasting key per environment, which opens nobody else's channel", () =>
    Effect.gen(function* () {
      const alice = yield* identity(ALICE_PRIVATE);
      const carols = yield* Effect.gen(function* () {
        const racing = yield* Effect.all([loadIdentity, loadIdentity], {
          concurrency: "unbounded",
        });
        return [...racing, yield* loadIdentity];
      }).pipe(Effect.provide(layerSecrets()));
      const publicKeys = yield* Effect.forEach(carols, (carol) => carol.publicKey);
      assert.strictEqual(new Set(publicKeys).size, 1);

      const channelKeys = [
        yield* alice.sharedKey(BOB_PUBLIC),
        yield* carols[0]!.sharedKey(BOB_PUBLIC),
        yield* carols[0]!.sharedKey(ALICE_PUBLIC),
      ].map(Hex.encode);
      assert.strictEqual(new Set(channelKeys).size, channelKeys.length);
    }),
  );

  it.effect("refuses low-order, malformed and own public keys", () =>
    Effect.gen(function* () {
      const alice = yield* identity(ALICE_PRIVATE);
      const ownWithTopBit = fromHex(
        "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4eea",
      );
      const lowOrder = [
        "00".repeat(32),
        `01${"00".repeat(31)}`,
        "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
        "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
        `ec${"ff".repeat(30)}7f`,
        `ed${"ff".repeat(30)}7f`,
        `ee${"ff".repeat(30)}7f`,
      ].map((hex) => Base64Url.encode(fromHex(hex)));
      const refused = [
        ...lowOrder,
        ALICE_PUBLIC,
        Base64Url.encode(ownWithTopBit),
        "",
        "not a key",
        BOB_PUBLIC.slice(0, -2),
        `${BOB_PUBLIC}=`,
        // The same 32 bytes as Bob's key, with the unused last bits set.
        `${BOB_PUBLIC.slice(0, -1)}9`,
      ];

      for (const publicKey of refused) {
        const error = yield* Effect.flip(alice.sharedKey(publicKey));
        assert.strictEqual(error.operation, "derive", publicKey);
      }
    }),
  );

  it.effect("binds every field of the transcript", () =>
    Effect.gen(function* () {
      const code = yield* verificationCodeOf({ open, opened, reveal });
      const openVariants = variantsOf(open, openChanges);

      for (const variant of openVariants) {
        const detail = JSON.stringify(variant);
        assert.isFalse(yield* commitmentHolds(variant, reveal), detail);
        assert.notStrictEqual(
          yield* verificationCodeOf({ open: variant, opened, reveal }),
          code,
          detail,
        );
      }
      const transcripts = [
        { open: { ...open, commitment: OTHER_BYTES }, opened, reveal },
        ...variantsOf(opened, openedChanges).map((variant) => ({ open, opened: variant, reveal })),
        ...variantsOf(reveal, revealChanges).map((variant) => ({ open, opened, reveal: variant })),
      ];
      for (const transcript of transcripts) {
        assert.notStrictEqual(
          yield* verificationCodeOf(transcript),
          code,
          JSON.stringify(transcript),
        );
      }
    }),
  );

  it.effect("holds the asker to the key, nonce and ask it committed to", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* commitmentHolds(open, reveal));
      assert.isFalse(yield* commitmentHolds(open, { ...reveal, publicKey: OTHER_BYTES }));
      assert.isFalse(yield* commitmentHolds(open, { ...reveal, nonce: OTHER_BYTES }));
      assert.isFalse(yield* commitmentHolds(open, { ...reveal, askId: "ask-2" }));
    }),
  );

  it.effect("tells apart text moved between neighbouring fields", () =>
    Effect.gen(function* () {
      const commitment = (environmentId: string, label: string, members: LanAskOpen["members"]) =>
        commitmentOf(
          { ...open, environmentId: EnvironmentId.make(environmentId), label, members },
          reveal,
        );
      const member = (environmentId: string, label: string) => ({
        environmentId: EnvironmentId.make(environmentId),
        label,
      });

      const hashes = [
        yield* commitment("ab", "c", [member("de", "f")]),
        yield* commitment("a", "bc", [member("de", "f")]),
        yield* commitment("ab", "c", [member("d", "ef")]),
      ];
      assert.strictEqual(new Set(hashes).size, hashes.length);
    }),
  );
});
