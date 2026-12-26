// Local fixtures share the dev cluster and migration template. Keep the database names
// distinct so parallel processes and named cases do not reset one another's databases.
import { SQL } from "../../core/src/runtime/postgres.ts";
import { cloneTestDb, DEV_PG_SERVER, devPgUp, findPgBin } from "../dev-pg.ts";

export const pgAvailable = !!findPgBin("pg_ctl");
const processDb = `network_test_${process.pid}`;
export const TEST_PG_URL = `${DEV_PG_SERVER}/${processDb}`;
const namedDb = (name: string) => `platform_test_${process.pid}_${name}`;

/** The Observatory and shared integration tests use one database per process. */
export function testDb(): Promise<string> {
  return cloneTestDb(processDb, { skipUp: process.env.OBSERVATORY_TEST_REQUIRE_RUNNING_PG === "1" });
}

export function dropTestDb(): Promise<void> {
  return dropDb(TEST_PG_URL);
}

/** Named cases can use several migrated databases in the same process. */
export function migratedDb(name: string): Promise<string> {
  return cloneTestDb(namedDb(name));
}

async function resetDatabase(db: string, create: boolean, force = true): Promise<void> {
  if (!/^[a-z0-9_]+$/.test(db) || db === "network" || db === "postgres") {
    throw new Error(`Invalid test database name: ${db}`);
  }
  const sql = new SQL({ url: `${DEV_PG_SERVER}/postgres`, max: 1, idleTimeout: 5 });
  try {
    await sql.unsafe("set lock_timeout = '5s'");
    await sql.unsafe(`drop database if exists ${db}${force ? " with (force)" : ""}`);
    if (create) await sql.unsafe(`create database ${db}`);
  } finally {
    await sql.close();
  }
}

/** Migration and upgrade tests start with no tables. */
export async function emptyDb(name: string): Promise<string> {
  if (process.env.LIVE_TEST_EXISTING_POSTGRES_ONLY !== "1") await devPgUp();
  const db = namedDb(name);
  await resetDatabase(db, true);
  return `${DEV_PG_SERVER}/${db}`;
}

export async function dropDb(url: string, options: { force?: boolean } = {}): Promise<void> {
  if (pgAvailable) await resetDatabase(new URL(url).pathname.slice(1), false, options.force);
}
