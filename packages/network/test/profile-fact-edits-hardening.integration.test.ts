import { afterAll, beforeAll, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import type { AppId } from "../../core/src/types.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { ProfileFactEdits, type ProfileFactChange } from "../service/profile-fact-edits.ts";

const baseAt = Date.UTC(2026, 10, 16, 16);
const personId = "00000000-0000-0000-0000-000000000081";
const owner = { app: "ntwrk", memberId: "ntwrk-fact-hardening-owner" } as const;

let url: string;
let sql: SQL;

function scoped<T>(app: AppId, work: (tx: SQL) => Promise<T>): Promise<T> {
  return sql.begin(async tx => {
    await tx`set local role network_service`;
    await tx`select set_config('app.app_id',${app},true)`;
    return work(tx);
  });
}

if (pgAvailable) {
  beforeAll(async () => {
    url = await migratedDb("profile_fact_edits_hardening");
    sql = new SQL(url);
    await sql`insert into platform.people(id,lowest_age) values (${personId},32)`;
    await sql`insert into network.members (app_id,id,name,home_city,person_id) values (${owner.app},${owner.memberId},'Ari','nyc',${personId})`;
    await sql`insert into platform.memberships (app_id,member_id,person_id,state) values (${owner.app},${owner.memberId},${personId},'active')`;
    await sql`insert into network.facets (app_id,id,member_id,kind,value,privacy_scope,provenance,source,tags,valid_from,valid_to) values
      (${owner.app},'fact-fractional',${owner.memberId},'fact','Fractional clock fact','matchable','said','chat','{}',${new Date(baseAt - 10_000)},${new Date(baseAt + 600_000)}),
      (${owner.app},'fact-expiring',${owner.memberId},'fact','Expiring during confirm','matchable','said','chat','{}',${new Date(baseAt - 10_000)},${new Date(baseAt + 5_000)})`;
  }, 120_000);
  afterAll(async () => {
    await sql?.close();
    if (url) await dropDb(url);
  });
}

test.skipIf(!pgAvailable)("ProfileFactEdits truncates fractional timestamps for AAD round-trip and fails closed on non-finite clocks and inherited change properties", async () => {
  let clock = baseAt + 0.75;
  const store = new ProfileFactEdits("hardening-secret", () => clock);

  const listed = await scoped(owner.app, tx => store.list(tx, owner));
  const fracFact = listed.facts.find(f => f.value === "Fractional clock fact");
  expect(fracFact).toBeDefined();

  // Inherited prototype properties on change must be rejected
  const inheritedChange = Object.create({ kind: "remove" }) as ProfileFactChange;
  expect(await scoped(owner.app, tx => store.stage(tx, owner, { reference: fracFact!.reference, change: inheritedChange }))).toBeUndefined();

  // Fractional clock must still allow AES-GCM AAD decryption on stageIsCurrent and confirm
  const draft = await scoped(owner.app, tx => store.stage(tx, owner, { reference: fracFact!.reference, change: { kind: "correct", value: "Updated fact" } }));
  expect(draft).toBeDefined();
  expect(Number.isInteger(draft!.expiresAt)).toBe(true);
  expect(await scoped(owner.app, tx => store.stageIsCurrent(tx, owner, draft!.code))).toBe(true);
  const applied = await scoped(owner.app, tx => store.confirm(tx, owner, draft!.code));
  expect(applied?.change).toEqual({ kind: "correct", value: "Updated fact" });

  // Non-finite clock fails closed instead of crashing PostgreSQL with Invalid Date
  clock = Number.NaN;
  expect(await scoped(owner.app, tx => store.list(tx, owner))).toEqual({ facts: [], hasMore: false });
  expect(await scoped(owner.app, tx => store.stage(tx, owner, { reference: fracFact!.reference, change: { kind: "remove" } }))).toBeUndefined();
});

test.skipIf(!pgAvailable)("ProfileFactEdits.confirm refuses to apply when the fact validity window expires before confirmedAt", async () => {
  let tick = 0;
  const times = [
    baseAt, // list
    baseAt, // stage
    baseAt + 1_000, // confirm initial now
    baseAt + 2_000, // lockFact now (still < valid_to = baseAt + 5_000)
    baseAt + 6_000, // confirmedAt (>= valid_to = baseAt + 5_000, fact expired!)
  ];
  const store = new ProfileFactEdits("hardening-secret-2", () => times[Math.min(tick++, times.length - 1)]!);

  const listed = await scoped(owner.app, tx => store.list(tx, owner));
  const expiring = listed.facts.find(f => f.value === "Expiring during confirm");
  expect(expiring).toBeDefined();

  const draft = await scoped(owner.app, tx => store.stage(tx, owner, { reference: expiring!.reference, change: { kind: "remove" } }));
  expect(draft).toBeDefined();

  const applied = await scoped(owner.app, tx => store.confirm(tx, owner, draft!.code));
  expect(applied).toBeUndefined();
  expect(await sql`select id from network.facets where id='fact-expiring'`).toHaveLength(1);
});
