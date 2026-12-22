import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { Accounts } from "../../platform/src/accounts.ts";
import { PgPeopleStore } from "../../platform/src/pg-store.ts";
import { calendarReplyCurrent, issueCalendarInvite, requestedCalendarFile } from "../service/calendar-invite.ts";

test.skipIf(!pgAvailable)(
  "calendar invite issuance, reply currency, and ICS download enforce staff holds, safety quarantine, report carryovers, and failed age checks under network_service FORCE RLS",
  async () => {
    const url = await migratedDb("network_calendar_invite_safety");
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 10, 16, 15));
    const app = APPS.ntwrk;
    const networkId = `${app.id}:nyc`;
    const store = new PgPeopleStore(sql);
    const accounts = new Accounts(store, { hashKey: "calendar-invite-safety-key", now: () => clock.now(), apps: id => APPS[id], sql });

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

      const clean = await makeMember("+12125551001", "Clean");
      const held = await makeMember("+12125551002", "Held");
      const quarantined = await makeMember("+12125551003", "Quarantined");
      const reportCarry = await makeMember("+12125551004", "ReportCarry");
      const ageFailed = await makeMember("+12125551005", "AgeFailed");
      const ageCarry = await makeMember("+12125551006", "AgeCarry");
      const clearedQuarantine = await makeMember("+12125551007", "ClearedQ");

      const allMembers = [clean, held, quarantined, reportCarry, ageFailed, ageCarry, clearedQuarantine];
      const meetingAt = clock.now() + 4 * HOUR;
      const oppId = "opp-cal-safety-1";

      await sql`insert into network.opportunities (app_id, id, kind, state, source, city, objective, meeting_at, created_at, updated_at)
        values (${app.id}, ${oppId}, 'intro', 'SCHEDULED', 'engine', 'nyc', 'Coffee', ${new Date(meetingAt)}, ${new Date(clock.now())}, ${new Date(clock.now())})`;
      for (const m of allMembers) {
        await sql`insert into network.participations (app_id, opportunity_id, member_id, role, status)
          values (${app.id}, ${oppId}, ${m.memberId}, 'participant', 'confirmed')`;
      }
      const state = {
        opps: [{
          id: oppId,
          stage: "scheduled",
          venue: "Blue Bottle Coffee",
          venueArea: "Williamsburg",
          city: "nyc",
          category: "social",
          scheduleRevision: 1,
          bookedTold: allMembers.map(m => m.memberId),
        }],
      };
      await sql`insert into network.network_state (id, version, state)
        values (${networkId}, 1, ${state}::jsonb)`;

      clock.advance(MINUTE);
      const now = clock.now();

      await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
        values (${held.personId}::uuid, ${app.id}, ${randomUUID()}::uuid, ${new Date(now)})`;
      await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at)
        values (${quarantined.personId}, 'severe_safety', 'love', true, ${now})`;
      await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at, cleared_at)
        values (${clearedQuarantine.personId}, 'resolved', 'love', true, ${now - HOUR}, ${now})`;
      await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
        values (${app.id}, 'ntwrk:nyc', 'rep-cal-1', ${reportCarry.personId}::uuid)`;
      await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values (${app.id}, ${`${ageFailed.memberId}:verify:age`}, ${ageFailed.memberId}, 'fact', 'Age check failed', array['verify:age:fail']::text[], 'agent_private', 'said', 'staff', 1, 'confirmed', ${new Date(now)})`;
      await sql`insert into platform.age_check_carryovers (person_id, app_id)
        values (${ageCarry.personId}::uuid, ${app.id})`;

      const asService = <T>(fn: (tx: SQL) => Promise<T>) => sql.begin(async tx => {
        await tx`set local role network_service`;
        await tx`select set_config('app.app_id', ${app.id}, true)`;
        return fn(tx);
      });

      // Clean adult and cleared-quarantine adult can issue and download calendar invites.
      const cleanIssued = await asService(tx =>
        issueCalendarInvite(tx, accounts, { app, memberId: clean.memberId, e164: clean.e164 }, networkId, {}, "https://ntwrk.party", now),
      );
      expect(cleanIssued?.link).toBeTruthy();
      const token = new URL(cleanIssued!.link!).searchParams.get("code")!;
      const okFile = await asService(tx => requestedCalendarFile(tx, accounts, app, token, () => now));
      expect(okFile.status).toBe(200);
      expect(await asService(tx => calendarReplyCurrent(tx, accounts, { app, memberId: clean.memberId, e164: clean.e164 }, cleanIssued!.body, () => now))).toBe(true);

      const clearedIssued = await asService(tx =>
        issueCalendarInvite(tx, accounts, { app, memberId: clearedQuarantine.memberId, e164: clearedQuarantine.e164 }, networkId, {}, "https://ntwrk.party", now),
      );
      expect(clearedIssued?.link).toBeTruthy();

      // Restricted members must be denied invite issuance.
      for (const [label, member] of [
        ["staff_hold", held],
        ["quarantine", quarantined],
        ["report_carryover", reportCarry],
        ["verify_age_fail", ageFailed],
        ["age_check_carryover", ageCarry],
      ] as const) {
        const owner = { app, memberId: member.memberId, e164: member.e164 };
        const issued = await asService(tx => issueCalendarInvite(tx, accounts, owner, networkId, {}, "https://ntwrk.party", now));
        expect(issued, label).toBeUndefined();
      }

      // Placing a safety quarantine AFTER issuance must immediately revoke ICS download and queued reply currency.
      await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at)
        values (${clean.personId}, 'post_issue_incident', 'love', true, ${now})`;
      const revokedFile = await asService(tx => requestedCalendarFile(tx, accounts, app, token, () => now));
      expect(revokedFile.status).toBe(404);
      expect(await asService(tx => calendarReplyCurrent(tx, accounts, { app, memberId: clean.memberId, e164: clean.e164 }, cleanIssued!.body, () => now))).toBe(false);
    } finally {
      await sql.close();
      await dropDb(url);
    }
  },
  60_000,
);
