import { expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { storedAgeReading, storedTeenStatus } from "../service/teen-roster.ts";

test("storedAgeReading fails closed when minorClearedAt or minorSignalAt is non-finite", () => {
  const signalAt = Date.UTC(2026, 10, 1, 12);
  const nanClear = storedAgeReading(22, { minorClearedAt: Number.NaN }, false, signalAt);
  expect(nanClear.signal).toBe(true);
  expect(nanClear.adult).toBe(false);

  const infClear = storedAgeReading(22, { minorClearedAt: Number.POSITIVE_INFINITY }, false, signalAt);
  expect(infClear.signal).toBe(true);
  expect(infClear.adult).toBe(false);

  const nanSignal = storedAgeReading(22, { minorClearedAt: signalAt + 1000 }, false, Number.NaN);
  expect(nanSignal.signal).toBe(true);
  expect(nanSignal.adult).toBe(false);
});

test.skipIf(!pgAvailable)("storedTeenStatus marks minor and contactMinor true when a stored member has an open DB minor_signal_at", async () => {
  const url = await migratedDb("teen_roster_hardening_signal");
  const sql = new SQL(url);
  const now = Date.UTC(2026, 10, 20, 15);
  try {
    const personId = "11111111-1111-4111-8111-111111111111";
    await sql`insert into platform.people (id, phone_hash, lowest_age)
      values (${personId}, ${"a".repeat(64)}, 22)`;
    await sql`insert into platform.person_minor_signals (person_id, at)
      values (${personId}, ${new Date(now - 60_000)})`;
    const memberId = "ntwrk_signal_member_1";
    await sql`insert into platform.memberships (app_id, person_id, member_id, state) values ('ntwrk', ${personId}, ${memberId}, 'active')`;
    await sql`insert into network.members (app_id, id, person_id, name, age, home_city, account_status)
      values ('ntwrk', ${memberId}, ${personId}, 'Sam', 22, 'nyc', 'active')`;
    const state = {
      members: [{ id: memberId, stage: "active", minor: false }],
      opps: [{ id: "opp-unmarked-1", stage: "probing", origin: "request", participants: [memberId], alternates: [] }],
      declinedIds: [],
      reports: [],
      trust: [],
    };
    await sql`insert into network.network_state (id, state, version) values ('ntwrk:nyc', ${sql.json(state)}, 1)`;

    const res = await storedTeenStatus(sql, "ntwrk", "opp-unmarked-1", now, [memberId]);
    expect(res.minor).toBe(true);
    expect(res.contactMinor).toBe(true);
  } finally {
    await sql.end();
    await dropDb(url);
  }
});

test.skipIf(!pgAvailable)("storedTeenStatus fails a marked teen opportunity when a roster member is banned in platform.matching_ages", async () => {
  const url = await migratedDb("teen_roster_hardening_authority");
  const sql = new SQL(url);
  const now = Date.UTC(2026, 10, 20, 15);
  try {
    const p1Id = "22222222-2222-4222-8222-222222222221";
    const p2Id = "22222222-2222-4222-8222-222222222222";
    await sql`insert into platform.people
      (id, phone_hash, lowest_age, birth_date, birth_lower, birth_upper, birth_youngest)
      values (${p1Id}, ${"1".repeat(64)}, 17, 20090510, 20090509, 20090510, 20090510)`;
    await sql`insert into platform.people
      (id, phone_hash, lowest_age, birth_date, birth_lower, birth_upper, birth_youngest)
      values (${p2Id}, ${"2".repeat(64)}, 17, 20090615, 20090614, 20090615, 20090615)`;
    const m1 = "friendship_teen_1";
    const m2 = "friendship_teen_2";
    await sql`insert into platform.memberships (app_id, person_id, member_id, state)
      values ('friendship', ${p1Id}, ${m1}, 'active'), ('friendship', ${p2Id}, ${m2}, 'active')`;
    await sql`insert into network.members (app_id, id, person_id, name, age, home_city, account_status)
      values ('friendship', ${m1}, ${p1Id}, 'T1', 17, 'nyc', 'active'),
             ('friendship', ${m2}, ${p2Id}, 'T2', 17, 'nyc', 'active')`;
    const state = {
      members: [
        { id: m1, stage: "active", minor: true },
        { id: m2, stage: "active", minor: true },
      ],
      opps: [{
        id: "opp-teen-1",
        stage: "probing",
        origin: "engine",
        kind: "intro",
        category: "hobby",
        generator: "activity_partner",
        format: "one_to_one",
        roles: { [m1]: "peer", [m2]: "peer" },
        participants: [m1, m2],
        alternates: [],
        teenRuleAt: now - 10_000,
      }],
      declinedIds: [],
      reports: [],
      trust: [],
    };
    await sql`insert into network.network_state (id, state, version) values ('friendship:nyc', ${sql.json(state)}, 1)`;

    for (const mid of [m1, m2]) {
      await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values ('friendship', ${mid + ":verify:age"}, ${mid}, 'verification', 'age passed', ${sql.array(["verify:age:pass"], "TEXT")}, 'agent_private', 'vouched', 'staff', 1, 'confirmed', ${new Date(now - 60_000)})`;
    }
    const beforeBan = await storedTeenStatus(sql, "friendship", "opp-teen-1", now, [m1, m2]);
    expect(beforeBan.status).toBe("current");

    await sql`insert into platform.bans (id, scope, person_id, reason, banned_by, at)
      values ('ban-teen-2', 'person', ${p2Id}, 'safety', 'staff', ${new Date(now - 5_000)})`;

    const res = await storedTeenStatus(sql, "friendship", "opp-teen-1", now, [m1, m2]);
    expect(res.status).toBe("failed");
    expect(res.minor).toBe(true);
  } finally {
    await sql.end();
    await dropDb(url);
  }
});

test.skipIf(!pgAvailable)("storedTeenStatus fails closed on non-finite now timestamp", async () => {
  const url = await migratedDb("teen_roster_hardening_now");
  const sql = new SQL(url);
  try {
    const res = await storedTeenStatus(sql, "friendship", "opp-any", Number.NaN, ["m1"]);
    expect(res).toEqual({ status: "failed", minor: true, contactMinor: true, agePassed: false, ageFailed: false });
  } finally {
    await sql.end();
    await dropDb(url);
  }
});
