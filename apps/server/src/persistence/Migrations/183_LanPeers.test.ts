import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as LanPeers from "../../lan/LanPeers.ts";
import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("183_LanPeers", (it) => {
  it.effect("keeps existing sessions, and stores machines without reviving a forgotten one", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 182 });
      yield* sql`
        INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
        VALUES ('session-1', 'mcp-client', '[]', 'bearer-access-token', '2026-12-01', '2027-01-01')
      `;
      yield* runMigrations();
      assert.deepStrictEqual(
        yield* sql`SELECT session_id, pairing_link_id, revoked_at FROM auth_sessions`,
        [{ session_id: "session-1", pairing_link_id: null, revoked_at: null }],
      );

      const peers = yield* LanPeers.LanPeers.pipe(Effect.provide(LanPeers.layer));
      const box: LanPeers.LanPeerRecord = {
        environmentId: EnvironmentId.make("environment-box"),
        label: "Box",
        os: "linux",
        publicKey: "key",
        address: "192.168.1.20",
        port: 41773,
        forwardPort: 50001,
        access: "full-access",
        granted: null,
        introducedBy: null,
        connectedAt: DateTime.makeUnsafe("2026-12-25T00:00:00.000Z"),
      };
      yield* peers.save(box);
      yield* peers.update(box.environmentId, { address: "192.168.1.21", forwardPort: null });
      assert.deepStrictEqual(yield* peers.list, [
        { ...box, address: "192.168.1.21", forwardPort: null },
      ]);
      yield* peers.remove(box.environmentId);
      yield* peers.update(box.environmentId, { address: "192.168.1.22" });
      assert.deepStrictEqual(yield* peers.list, []);

      const refusal: LanPeers.LanRefusalRecord = {
        publicKey: box.publicKey,
        environmentId: box.environmentId,
        label: "Box",
        kind: "blocked",
        refusedAt: box.connectedAt,
      };
      const impostor = { ...refusal, publicKey: "other-key" };
      yield* Effect.forEach([refusal, impostor], peers.refuse);
      yield* peers.refuse({ ...refusal, kind: "disconnected" });
      yield* peers.pardon(impostor.publicKey);
      assert.deepStrictEqual(yield* peers.refusals, [{ ...refusal, kind: "disconnected" }]);
    }),
  );
});
