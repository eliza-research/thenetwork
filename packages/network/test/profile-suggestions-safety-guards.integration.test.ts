import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { findExecutable } from "../../core/src/runtime/process.ts";
import { cloneTestDb, DEV_PG_PORT, devPgUp } from "../../db/dev-pg.ts";
import { ProfileSuggestions, type SourceSuggestion, type SuggestionOwner } from "../service/profile-suggestions.ts";

const pgAvailable = ["16", "17", "18"].some(v => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) || !!findExecutable("pg_ctl");
const NOW = Date.UTC(2026, 9, 17, 12);
const DB = `profile_suggestions_safety_${process.pid}`;
const BASE = `postgres://${process.env.USER ?? "postgres"}@localhost:${DEV_PG_PORT}`;

const candidate = (): SourceSuggestion => ({
  connectionId: "owned-google-connection",
  source: "gmail",
  observedAt: NOW - 1000,
  kind: "interest",
  value: "I enjoy climbing",
  tags: ["climbing"],
  confidence: 0.7,
  scope: "agent_private",
});

const input = () => ({
  windowStart: NOW - 60_000,
  windowEnd: NOW,
  timezone: "America/Los_Angeles",
  allowedKinds: ["interest" as const],
  expiresAt: NOW + 60_000,
  retainOnDisconnect: false,
  suggestions: [candidate()],
});

describe.runIf(pgAvailable)("ProfileSuggestions safety, quarantine, minor-signal, and age-authority guards", () => {
  let sql: SQL;

  beforeAll(async () => {
    await devPgUp();
  }, 120_000);

  beforeEach(async () => {
    await sql?.close();
    sql = new SQL(await cloneTestDb(DB, { skipUp: true }));
  }, 60_000);

  afterAll(async () => {
    await sql?.close();
    const admin = new SQL(`${BASE}/postgres`);
    try { await admin.unsafe(`drop database if exists ${DB} with (force)`); } finally { await admin.close(); }
  }, 60_000);

  async function seed(app: "ntwrk" | "love", memberId: string, phoneHash: string) {
    const owner: SuggestionOwner = { personId: randomUUID(), app, chatId: `chat-${memberId}`, userId: `user-${memberId}`, organizationId: "org-1" };
    await sql`insert into platform.people(id,lowest_age,phone_hash) values(${owner.personId},30,${phoneHash})`;
    await sql`insert into platform.memberships(person_id,app_id,member_id,state,first_name,profile) values(${owner.personId},${app},${memberId},'active','Alex','{}')`;
    await sql`insert into network.members(id,app_id,person_id,name,age,home_city,account_status) values(${memberId},${app},${owner.personId},'Alex',30,'nyc','active')`;
    // Execute inside network_service FORCE RLS role via authorizeOwner hook.
    const store = new ProfileSuggestions(
      sql,
      async () => ({ issuedAt: NOW }),
      async (who, tx) => {
        await tx.unsafe("set local role network_service");
        await tx`select set_config('app.app_id', ${who.app}, true)`;
        return true;
      },
    );
    return { owner, store };
  }

  test("blocks propose and decide on active quarantine, staff/report safety holds, minor signals, ageConflict, and valid verify:age:fail under network_service FORCE RLS", async () => {
    const { owner, store } = await seed("love", "member-love-1", "hash-love-1");

    // Baseline succeeds and we keep a pending batch to test decide() revocation under quarantine.
    const batch = (await store.propose(owner, input(), NOW))!;
    expect(batch).toBeTruthy();

    // 1. Active person_safety_quarantine blocks decide() and propose(); clearing restores eligibility.
    await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at, cleared_at)
      values (${owner.personId}, 'safety_review', 'ntwrk', true, ${NOW}, null)`;
    expect(await store.decide(owner, { batchId: batch.id, revision: batch.revision, decisions: [{ suggestionId: batch.suggestions[0]!.id, action: "accept" }] }, NOW)).toEqual({ kind: "denied" });
    expect(await store.propose(owner, input(), NOW)).toBeNull();
    await sql`update platform.person_safety_quarantine set active = false, cleared_at = ${NOW} where person_id = ${owner.personId}`;
    expect(await store.propose(owner, input(), NOW)).toBeTruthy();

    // 2. Open person_minor_signals blocks propose().
    await sql`insert into platform.person_minor_signals (person_id, at) values (${owner.personId}::uuid, ${new Date(NOW)})`;
    expect(await store.propose(owner, input(), NOW)).toBeNull();
    await sql`delete from platform.person_minor_signals where person_id = ${owner.personId}::uuid`;

    // 3. Active staff_safety_holds and report_safety_carryovers block propose().
    await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
      values (${owner.personId}::uuid, 'love', ${randomUUID()}::uuid, ${new Date(NOW)})`;
    expect(await store.propose(owner, input(), NOW)).toBeNull();
    await sql`delete from platform.staff_safety_holds where person_id = ${owner.personId}::uuid`;

    await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
      values ('love', 'love:nyc', 'rep-1', ${owner.personId}::uuid)`;
    expect(await store.propose(owner, input(), NOW)).toBeNull();
    await sql`delete from platform.report_safety_carryovers where person_id = ${owner.personId}::uuid`;

    // 4. Expired or future staff verify:age:fail facets do not block on love; currently valid facet blocks.
    await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, valid_from, valid_to)
      values
        ('love', 'member-love-1:verify:age:expired', 'member-love-1', 'fact', 'expired', array['verify:age:fail']::text[], 'agent_private', 'vouched', 'staff', 'confirmed', ${new Date(NOW - 7_200_000)}, ${new Date(NOW - 3_600_000)}),
        ('love', 'member-love-1:verify:age:future', 'member-love-1', 'fact', 'future', array['verify:age:fail']::text[], 'agent_private', 'vouched', 'staff', 'confirmed', ${new Date(NOW + 3_600_000)}, null)`;
    expect(await store.propose(owner, input(), NOW)).toBeTruthy();
    await sql`delete from network.facets where app_id = 'love' and member_id = 'member-love-1'`;

    await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, valid_from, valid_to)
      values ('love', 'member-love-1:verify:age:active', 'member-love-1', 'fact', 'failed', array['verify:age:fail']::text[], 'agent_private', 'vouched', 'staff', 'confirmed', ${new Date(NOW - 60_000)}, null)`;
    expect(await store.propose(owner, input(), NOW)).toBeNull();
    await sql`delete from network.facets where app_id = 'love' and member_id = 'member-love-1'`;

    // 5. age_check_carryovers blocks propose().
    await sql`insert into platform.age_check_carryovers (person_id, app_id) values (${owner.personId}::uuid, 'love')`;
    expect(await store.propose(owner, input(), NOW)).toBeNull();
    await sql`delete from platform.age_check_carryovers where person_id = ${owner.personId}::uuid`;

    // 6. Conflicting adult birth records (ageConflict) block propose().
    await sql`update platform.people set birth_date = 19950616, birth_lower = 19950615, birth_upper = 19950616, birth_youngest = 19950616 where id = ${owner.personId}::uuid`;
    await sql`insert into platform.age_floor (phone_hash, lowest_age, at, birth_lower, birth_upper, birth_youngest)
      values ('hash-love-1', 26, ${new Date(NOW)}, 20000101, 20000102, 20000102)`;
    expect(await store.propose(owner, input(), NOW)).toBeNull();
    await sql`delete from platform.age_floor where phone_hash = 'hash-love-1'`;
    await sql`update platform.people set birth_date = null, birth_lower = null, birth_upper = null, birth_youngest = null where id = ${owner.personId}::uuid`;
    expect(await store.propose(owner, input(), NOW)).toBeTruthy();
  }, 60_000);
});
