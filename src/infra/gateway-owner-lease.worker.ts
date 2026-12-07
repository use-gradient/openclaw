import { sql } from "kysely";
import { openDoctorStateSchemaReadAdmission } from "../state/openclaw-state-db-doctor-schema.js";
import { openOpenClawStateReadConnection } from "../state/openclaw-state-db-read-connection.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB as StateDatabase } from "../state/openclaw-state-db.generated.js";
import type { OpenClawStateReadRequest } from "../state/openclaw-state-read.types.js";
import {
  decodeGatewayOwnerLease,
  gatewayOwnerKey,
  type GatewayOwnerLeaseRow,
} from "./gateway-owner-lease.read.js";
import type { GatewayOwnerLeaseIdentity } from "./gateway-owner-lease.types.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "./kysely-sync.js";
import { type EngineConnection } from "./sql-connection.js";
import { runWithSqliteCleanup } from "./sqlite-lifecycle-errors.js";

type LeaseReadSource = Pick<
  OpenClawStateReadRequest,
  "databasePath" | "location" | "expectedIdentity" | "snapshotRoot"
>;

/** Lease inspection precedes runtime schema admission, including newer or quarantined state. */
export function inspectGatewayOwnerLease(
  source: LeaseReadSource,
  onAdmitted: () => void,
  schemaMaintenance: boolean,
): GatewayOwnerLeaseIdentity | undefined {
  const connection = openOpenClawStateReadConnection(
    source.databasePath,
    source.location,
    source.expectedIdentity,
    source.snapshotRoot,
  );
  return runWithSqliteCleanup(
    {
      release: () => {
        connection.close();
      },
    },
    "Gateway owner lease inspection",
    () => {
      const db = connection.database.db;
      let closeAdmission: (() => void) | undefined;
      if (schemaMaintenance) {
        closeAdmission = openDoctorStateSchemaReadAdmission(db);
      }
      return runWithSqliteCleanup(
        { release: () => closeAdmission?.() },
        "Gateway owner lease schema read admission",
        () => {
          onAdmitted();
          if (!tableExists(db, "state_leases")) {
            return undefined;
          }
          return readGatewayOwnerLeaseRows(db);
        },
      );
    },
  );
}

function readGatewayOwnerLeaseRows(db: EngineConnection): GatewayOwnerLeaseIdentity | undefined {
  // SQLite custody cannot trust a damaged lookup index.
  const stateDb = getNodeSqliteKysely<Pick<StateDatabase, "state_leases">>(db);
  const query = {
    compile: () =>
      /* kysely-allow-raw: maintenance authority inspection requires SQLite's NOT INDEXED table scan. */
      sql<GatewayOwnerLeaseRow>`SELECT owner, created_at AS createdAt,
        expires_at AS expiresAt, heartbeat_at AS heartbeatAt, payload_json AS payloadJson
        FROM ${sql`state_leases NOT INDEXED`}
        WHERE scope = ${gatewayOwnerKey.scope} AND lease_key = ${gatewayOwnerKey.key}
        LIMIT 2`.compile(stateDb),
  };
  const { rows } = executeSqliteQuerySync(db, query);
  if (rows.length > 1) {
    throw new Error(
      "Gateway owner lease identity is ambiguous during maintenance; stop OpenClaw processes and restore a verified state backup before retrying",
    );
  }
  return decodeGatewayOwnerLease(rows[0]);
}
