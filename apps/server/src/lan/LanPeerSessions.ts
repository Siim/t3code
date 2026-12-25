import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { LanPeersError } from "./LanPeers.ts";

/** Everything machines connected over the local network were given to sign in here with. */
export class LanPeerSessions extends Context.Service<
  LanPeerSessions,
  {
    /** A one-time code that links the machine to this environment, in a session that is its own. */
    readonly mintLinkCode: (input: {
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly access: AuthMcpClientAccess;
    }) => Effect.Effect<string, LanPeersError>;
    /**
     * Runs `mint` for a caller that signed in here. When it did so with a machine's code, the new
     * code is the machine's too, whoever ends up using it: nothing here can tell.
     */
    readonly mintThrough: <A extends { readonly id: string }, E>(
      callerSessionId: AuthSessionId,
      mint: Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | LanPeersError>;
    /** Ends every unused code of the machine, and every session that began with one. */
    readonly revoke: (environmentId: EnvironmentId) => Effect.Effect<void, LanPeersError>;
  }
>()("t3/lan/LanPeerSessions") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  /**
   * Taken in turns, so a code minted while its machine is removed is either on record before
   * `revoke` reads them, or refused because the session it is minted through has ended.
   */
  const turn = yield* Semaphore.make(1);

  const codesOf = SqlSchema.findAll({
    Request: EnvironmentId,
    Result: Schema.Struct({ pairingLinkId: Schema.String }),
    execute: (environmentId) => sql`
      SELECT pairing_link_id AS "pairingLinkId" FROM lan_peer_codes
      WHERE environment_id = ${environmentId}
    `,
  });
  const machineBehind = SqlSchema.findOneOption({
    Request: AuthSessionId,
    Result: Schema.Struct({ environmentId: EnvironmentId }),
    execute: (sessionId) => sql`
      SELECT codes.environment_id AS "environmentId"
      FROM auth_sessions AS sessions
      JOIN lan_peer_codes AS codes ON codes.pairing_link_id = sessions.pairing_link_id
      WHERE sessions.session_id = ${sessionId}
    `,
  });
  const sessionsFrom = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ sessionId: AuthSessionId }),
    execute: (pairingLinkId) => sql`
      SELECT session_id AS "sessionId" FROM auth_sessions
      WHERE pairing_link_id = ${pairingLinkId} AND revoked_at IS NULL
    `,
  });

  // Before anyone gets the code, so none is ever out that `revoke` does not know.
  const record = (pairingLinkId: string, environmentId: EnvironmentId) => sql`
    INSERT INTO lan_peer_codes (pairing_link_id, environment_id)
    VALUES (${pairingLinkId}, ${environmentId})
  `;

  const mintLinkCode: LanPeerSessions["Service"]["mintLinkCode"] = Effect.fn(
    "LanPeerSessions.mintLinkCode",
  )(
    function* ({ environmentId, label, access }) {
      const issued = yield* auth.issuePairingCredential({ access, purpose: "peer-link", label });
      yield* record(issued.id, environmentId);
      return issued.credential;
    },
    Effect.mapError((cause) => new LanPeersError({ cause })),
    turn.withPermit,
  );

  const mintThrough: LanPeerSessions["Service"]["mintThrough"] = Effect.fn(
    "LanPeerSessions.mintThrough",
  )(function* (callerSessionId, mint) {
    const machine = yield* machineBehind(callerSessionId).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => new LanPeersError({ cause })),
    );
    const issued = yield* mint;
    if (Option.isSome(machine)) {
      yield* record(issued.id, machine.value.environmentId).pipe(
        Effect.mapError((cause) => new LanPeersError({ cause })),
      );
    }
    return issued;
  }, turn.withPermit);

  const revoke: LanPeerSessions["Service"]["revoke"] = Effect.fn("LanPeerSessions.revoke")(
    function* (environmentId) {
      const codes = yield* codesOf(environmentId).pipe(NodeSqliteClient.readOnly);
      for (const { pairingLinkId } of codes) {
        // The code first: after it, no sign-in under way can still become a session.
        yield* auth.revokePairingLink(pairingLinkId);
        const sessions = yield* sessionsFrom(pairingLinkId).pipe(NodeSqliteClient.readOnly);
        for (const { sessionId } of sessions) yield* auth.revokeSession(sessionId);
        yield* sql`DELETE FROM lan_peer_codes WHERE pairing_link_id = ${pairingLinkId}`;
      }
    },
    Effect.mapError((cause) => new LanPeersError({ cause })),
    turn.withPermit,
  );

  return LanPeerSessions.of({ mintLinkCode, mintThrough, revoke });
});

export const layer = Layer.effect(LanPeerSessions, make);
