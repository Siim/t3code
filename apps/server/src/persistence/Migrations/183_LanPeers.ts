import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Machines connected over the local network, those a person turned away, and what traces a session
 * back to the machine it is for.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE lan_peers (
      environment_id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      os TEXT NOT NULL,
      public_key TEXT NOT NULL,
      address TEXT NOT NULL,
      port INTEGER NOT NULL,
      forward_port INTEGER,
      access TEXT,
      granted TEXT,
      introduced_by TEXT,
      connected_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE lan_refusals (
      public_key TEXT PRIMARY KEY,
      environment_id TEXT NOT NULL,
      label TEXT NOT NULL,
      kind TEXT NOT NULL,
      refused_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE lan_peer_codes (
      pairing_link_id TEXT PRIMARY KEY,
      environment_id TEXT NOT NULL
    )
  `;
  yield* sql`ALTER TABLE auth_sessions ADD COLUMN pairing_link_id TEXT`;
});
