import { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

export class LanPeersError extends Schema.TaggedError<LanPeersError>()("LanPeersError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Local network connections could not be read or saved.";
  }
}

/** A machine whose key a person confirmed, or that one such machine vouched for. */
export interface LanPeerRecord {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly os: ExecutionEnvironmentPlatformOs;
  /** Its confirmed X25519 key, which is its identity. The addresses below are only hints. */
  readonly publicKey: string;
  readonly address: string;
  readonly port: number;
  /** The loopback port that leads to it, kept across restarts because links and clients save it. */
  readonly forwardPort: number | null;
  readonly access: AuthMcpClientAccess | null;
  readonly granted: AuthMcpClientAccess | null;
  readonly introducedBy: string | null;
  readonly connectedAt: DateTime.Utc;
}

/** A machine that a person here turned away, by its key: anyone can claim an environment ID. */
export interface LanRefusalRecord {
  readonly publicKey: string;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** A disconnected one may ask again. Neither may be introduced by another machine. */
  readonly kind: "blocked" | "disconnected";
  readonly refusedAt: DateTime.Utc;
}

/** The machines connected over the local network, and those a person turned away. */
export class LanPeers extends Context.Service<
  LanPeers,
  {
    readonly list: Effect.Effect<ReadonlyArray<LanPeerRecord>, LanPeersError>;
    /** Adds the machine, or replaces what was known about it. */
    readonly save: (peer: LanPeerRecord) => Effect.Effect<void, LanPeersError>;
    /** Records where a connected machine was last reached, and the loopback port kept for it. */
    readonly update: (
      environmentId: EnvironmentId,
      patch: Partial<
        Pick<LanPeerRecord, "label" | "address" | "port" | "forwardPort" | "access" | "granted">
      >,
    ) => Effect.Effect<void, LanPeersError>;
    readonly remove: (environmentId: EnvironmentId) => Effect.Effect<void, LanPeersError>;
    readonly refusals: Effect.Effect<ReadonlyArray<LanRefusalRecord>, LanPeersError>;
    /** Adds the refusal, or replaces the one for the same key. */
    readonly refuse: (record: LanRefusalRecord) => Effect.Effect<void, LanPeersError>;
    /** Lifts the refusal of a key. */
    readonly pardon: (publicKey: string) => Effect.Effect<void, LanPeersError>;
  }
>()("t3/lan/LanPeers") {}

const PeerRow = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  os: ExecutionEnvironmentPlatformOs,
  publicKey: Schema.String,
  address: Schema.String,
  port: Schema.Int,
  forwardPort: Schema.NullOr(Schema.Int),
  access: Schema.NullOr(AuthMcpClientAccess),
  granted: Schema.NullOr(AuthMcpClientAccess),
  introducedBy: Schema.NullOr(Schema.String),
  connectedAt: Schema.DateTimeUtcFromString,
});

const RefusalRow = Schema.Struct({
  publicKey: Schema.String,
  environmentId: EnvironmentId,
  label: Schema.String,
  kind: Schema.Literals(["blocked", "disconnected"]),
  refusedAt: Schema.DateTimeUtcFromString,
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const selectPeers = sql`
    SELECT
      environment_id AS "environmentId",
      label AS "label",
      os AS "os",
      public_key AS "publicKey",
      address AS "address",
      port AS "port",
      forward_port AS "forwardPort",
      access AS "access",
      granted AS "granted",
      introduced_by AS "introducedBy",
      connected_at AS "connectedAt"
    FROM lan_peers
  `;
  const listPeerRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: PeerRow,
    execute: () => sql`${selectPeers} ORDER BY label, environment_id`,
  });
  const findPeerRow = SqlSchema.findOneOption({
    Request: EnvironmentId,
    Result: PeerRow,
    execute: (environmentId) => sql`${selectPeers} WHERE environment_id = ${environmentId}`,
  });
  const savePeerRow = SqlSchema.void({
    Request: PeerRow,
    execute: (peer) => sql`
      INSERT OR REPLACE INTO lan_peers (
        environment_id, label, os, public_key, address, port, forward_port, access, granted,
        introduced_by, connected_at
      ) VALUES (
        ${peer.environmentId}, ${peer.label}, ${peer.os}, ${peer.publicKey}, ${peer.address},
        ${peer.port}, ${peer.forwardPort}, ${peer.access}, ${peer.granted}, ${peer.introducedBy},
        ${peer.connectedAt}
      )
    `,
  });
  const listRefusalRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: RefusalRow,
    execute: () => sql`
      SELECT
        public_key AS "publicKey",
        environment_id AS "environmentId",
        label AS "label",
        kind AS "kind",
        refused_at AS "refusedAt"
      FROM lan_refusals
      ORDER BY label, public_key
    `,
  });
  const saveRefusalRow = SqlSchema.void({
    Request: RefusalRow,
    execute: (refusal) => sql`
      INSERT OR REPLACE INTO lan_refusals (public_key, environment_id, label, kind, refused_at)
      VALUES (
        ${refusal.publicKey}, ${refusal.environmentId}, ${refusal.label}, ${refusal.kind},
        ${refusal.refusedAt}
      )
    `,
  });

  return LanPeers.of({
    list: listPeerRows(undefined).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => new LanPeersError({ cause })),
      Effect.withSpan("LanPeers.list"),
    ),
    save: Effect.fn("LanPeers.save")(
      (peer) => savePeerRow(peer),
      Effect.mapError((cause) => new LanPeersError({ cause })),
    ),
    update: Effect.fn("LanPeers.update")(
      function* (environmentId, patch) {
        const peer = yield* findPeerRow(environmentId);
        // One forgotten in the meantime must not come back.
        if (Option.isSome(peer)) yield* savePeerRow({ ...peer.value, ...patch });
      },
      sql.withTransaction,
      Effect.mapError((cause) => new LanPeersError({ cause })),
    ),
    remove: Effect.fn("LanPeers.remove")(
      (environmentId) => sql`DELETE FROM lan_peers WHERE environment_id = ${environmentId}`,
      Effect.asVoid,
      Effect.mapError((cause) => new LanPeersError({ cause })),
    ),
    refusals: listRefusalRows(undefined).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => new LanPeersError({ cause })),
      Effect.withSpan("LanPeers.refusals"),
    ),
    refuse: Effect.fn("LanPeers.refuse")(
      (record) => saveRefusalRow(record),
      Effect.mapError((cause) => new LanPeersError({ cause })),
    ),
    pardon: Effect.fn("LanPeers.pardon")(
      (publicKey) => sql`DELETE FROM lan_refusals WHERE public_key = ${publicKey}`,
      Effect.asVoid,
      Effect.mapError((cause) => new LanPeersError({ cause })),
    ),
  });
});

export const layer = Layer.effect(LanPeers, make);
