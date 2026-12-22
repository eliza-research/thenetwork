import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { Accounts } from "../../platform/src/accounts.ts";
import { PgPeopleStore } from "../../platform/src/pg-store.ts";
import { currentGatheringMember, gatheringRsvpRoster, saveGatheringRsvp } from "../service/monthly-gathering-rsvp.ts";

test.skipIf(!pgAvailable)(
  "monthly gathering RSVP and roster enforce staff holds, safety quarantine, report carryovers, minor signals, and failed age checks under network_service FORCE RLS",
  async () => {
    const url = await migratedDb("network_gathering_rsvp_safety");
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 10, 16, 18));
    const app = APPS.ntwrk;
    const store = new PgPeopleStore(sql);
    const accounts = new Accounts(store, { hashKey: "gathering-rsvp-safety-key", now: () => clock.now(), apps: id => APPS[id], sql });

    try {
      const makeMember = async (e164: string, name: string) => {
        expect(await accounts.invite(app, e164)).toBeTruthy();
        const res = await accounts.join(app, { e164, personId: null }, {
          firstName: name,
          age: 30,
          homeCity: "nyc",
          consent: { sms: true, wording: app.consent.text },
        });
        if (!res.ok) throw new Error(`join failed: ${res.error}`);
        const person = await accounts.personFor(e164);
        if (!person) throw new Error("missing person");
        await sql`insert into network.members (app_id, id, person_id, name, age, home_city, home_area, account_status, opted_out, participation_state, prefs, joined_at)
          values (${app.id}, ${res.membership.memberId}, ${person.id}::uuid, ${name}, 30, 'nyc', 'Brooklyn', 'active', false, 'normal', '{}'::jsonb, ${new Date(clock.now())})
          on conflict (app_id, id) do update set person_id = excluded.person_id, account_status = 'active', opted_out = false, home_city = 'nyc'`;
        return { e164, memberId: res.membership.memberId, personId: person.id };
      };

      const clean = await makeMember("+12125550701", "Clean");
      const held = await makeMember("+12125550702", "Held");
      const quarantined = await makeMember("+12125550703", "Quarantined");
      const ageFailed = await makeMember("+12125550704", "AgeFailed");
      const minorSignaled = await makeMember("+12125550705", "MinorSig");
      const reportCarry = await makeMember("+12125550706", "ReportCarry");
      const ageCarry = await makeMember("+12125550707", "AgeCarry");
      const clearedQuarantine = await makeMember("+12125550708", "ClearedQ");

      const gatheringId = randomUUID();
      const approvedAt = clock.now();
      const startsAt = approvedAt + 2 * HOUR;
      await sql`insert into network.monthly_gatherings (app_id, id, city, month, venue_kind, venue_ref, venue_name,
        starts_at, ends_at, capacity, status, revision, created_by, created_at, reviewed_by, reviewed_at)
        values (${app.id}, ${gatheringId}::uuid, 'nyc', '2026-11', 'curated', 'prospect_park', 'Prospect Park',
          ${new Date(startsAt)}, ${new Date(startsAt + HOUR)}, 20, 'approved', 1, 'staff', ${new Date(approvedAt)}, 'staff', ${new Date(approvedAt)})`;

      clock.advance(MINUTE);
      const now = clock.now();
      const key = { id: gatheringId, revision: 1 };

      // Apply authoritative DB safety / age restrictions across each distinct source.
      await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
        values (${held.personId}::uuid, ${app.id}, ${randomUUID()}::uuid, ${new Date(now)})`;
      await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at)
        values (${quarantined.personId}, 'severe_safety', 'love', true, ${now})`;
      await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at, cleared_at)
        values (${clearedQuarantine.personId}, 'resolved', 'love', true, ${now - HOUR}, ${now})`;
      await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values (${app.id}, ${`${ageFailed.memberId}:verify:age`}, ${ageFailed.memberId}, 'fact', 'Age check failed', array['verify:age:fail']::text[], 'agent_private', 'said', 'staff', 1, 'confirmed', ${new Date(now)})`;
      await sql`insert into platform.person_minor_signals (person_id, at)
        values (${minorSignaled.personId}::uuid, ${new Date(now)})`;
      await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
        values (${app.id}, 'ntwrk:nyc', 'rep-1', ${reportCarry.personId}::uuid)`;
      await sql`insert into platform.age_check_carryovers (person_id, app_id)
        values (${ageCarry.personId}::uuid, ${app.id})`;

      const asService = <T>(fn: (tx: SQL) => Promise<T>) => sql.begin(async tx => {
        await tx`set local role network_service`;
        await tx`select set_config('app.app_id', ${app.id}, true)`;
        return fn(tx);
      });

      // Clean adult member and cleared-quarantine adult succeed under network_service FORCE RLS.
      const cleanRes = await asService(tx =>
        saveGatheringRsvp(tx, accounts, { app, memberId: clean.memberId, e164: clean.e164 }, { ...key, choice: "attending" }, { id: "turn-clean", at: now }, now),
      );
      expect(cleanRes).toBe("Your gathering RSVP is recorded.");
      expect(await asService(tx => currentGatheringMember(tx, accounts, { app, memberId: clearedQuarantine.memberId, e164: clearedQuarantine.e164 }, "nyc", now))).toBe(true);

      // Every restricted member must be refused both RSVP admission and currentGatheringMember eligibility.
      for (const [label, member] of [
        ["staff_hold", held],
        ["quarantine", quarantined],
        ["verify_age_fail", ageFailed],
        ["minor_signal", minorSignaled],
        ["report_carryover", reportCarry],
        ["age_check_carryover", ageCarry],
      ] as const) {
        const owner = { app, memberId: member.memberId, e164: member.e164 };
        expect(await asService(tx => currentGatheringMember(tx, accounts, owner, "nyc", now)), label).toBe(false);
        expect(await asService(tx =>
          saveGatheringRsvp(tx, accounts, owner, { ...key, choice: "grouping" }, { id: `turn-${label}`, at: now }, now),
        ), label).toBeUndefined();
      }

      // If a clean member is placed on safety hold AFTER RSVPing, gatheringRsvpRoster must exclude them.
      await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
        values (${clean.personId}::uuid, null, ${randomUUID()}::uuid, ${new Date(now)})`;
      const roster = await asService(tx => gatheringRsvpRoster(tx, accounts, app, key, now));
      expect(roster).toEqual([]);
    } finally {
      await sql.close();
      await dropDb(url);
    }
  },
  60_000,
);
