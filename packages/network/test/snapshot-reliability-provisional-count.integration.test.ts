// The snapshot reliability read must carry the outstanding provisional count, not
// just the boolean: snapshot.ts maps rr.provisional_no_show_count with a boolean
// fallback, so a reliability SELECT that omits the column reads every stored
// count >= 2 back as 1 and the engine sees one outstanding provisional where two
// are stored. Both the scoped and unscoped SELECTs select the count; this test
// pins both reads with a stored count of 2 (and a count of 1 as the control).
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { findExecutable } from "../../core/src/runtime/process.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { cloneTestDb, DEV_PG_PORT } from "../../db/dev-pg.ts";
import { loadSnapshot } from "../service/snapshot.ts";

const pgAvailable = ["16", "17", "18"].some(v => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) || !!findExecutable("pg_ctl");
const db = `network_snapshot_reliability_count_${randomUUID().replaceAll("-", "")}`;
const admin = new SQL({ url: `postgres://${process.env.USER ?? "postgres"}@127.0.0.1:${DEV_PG_PORT}/postgres`, max: 1 });
const url = `postgres://${process.env.USER ?? "postgres"}@127.0.0.1:${DEV_PG_PORT}/${db}`;
const START = Date.parse("2026-10-05T07:00:00Z");
const NOW = Date.parse("2026-11-20T00:00:00Z");
const twoPerson = randomUUID();
const onePerson = randomUUID();
let sql: SQL;

describe.skipIf(!pgAvailable)("snapshot reliability provisional count (Postgres)", () => {
  beforeAll(async () => {
    await cloneTestDb(db);
    sql = new SQL({ url, max: 2 });
    const app = "ntwrk";
    await sql`insert into platform.people (id, lowest_age) values (${twoPerson}, 32), (${onePerson}, 32)`;
    await sql`insert into network.members (app_id, id, name, home_city, age, account_status, person_id, joined_at) values
      (${app}, 's88:two', 'Tess Two', 'nyc', 32, 'active', ${twoPerson}, ${new Date(START)}),
      (${app}, 's88:one', 'Ollie One', 'nyc', 32, 'active', ${onePerson}, ${new Date(START)})`;
    await sql`insert into platform.member_reliability
      (person_id, phone_hash, strikes, provisional_no_show, provisional_no_show_count, updated_at) values
      (${twoPerson}, 'hash-two', 5, true, 2, ${NOW}),
      (${onePerson}, 'hash-one', 2, true, 1, ${NOW})`;
  }, 120_000);
  afterAll(async () => { await sql?.close(); await admin.unsafe(`drop database if exists ${db} with (force)`); await admin.close(); });

  test("unscoped snapshot reads the stored count, not the boolean fallback", async () => {
    const snap = await loadSnapshot(sql, NOW, { app: "ntwrk" });
    expect(snap.reliability?.["s88:two"]).toMatchObject({ strikes: 5, provisionalNoShow: true, provisionalNoShowCount: 2 });
    expect(snap.reliability?.["s88:one"]).toMatchObject({ strikes: 2, provisionalNoShow: true, provisionalNoShowCount: 1 });
  }, 120_000);

  test("scoped snapshot reads the stored count too", async () => {
    const snap = await loadSnapshot(sql, NOW, { app: "ntwrk", homeCities: ["nyc"] });
    expect(snap.reliability?.["s88:two"]).toMatchObject({ provisionalNoShow: true, provisionalNoShowCount: 2 });
    expect(snap.reliability?.["s88:one"]).toMatchObject({ provisionalNoShow: true, provisionalNoShowCount: 1 });
  }, 120_000);
});
