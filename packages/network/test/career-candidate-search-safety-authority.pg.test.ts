import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { Accounts } from "../../platform/src/accounts.ts";
import { PgPeopleStore } from "../../platform/src/pg-store.ts";
import { applyCareerSearchCommand, careerSearchCommand, careerSearchCurrentOwner } from "../service/career-candidate-search.ts";

test.skipIf(!pgAvailable)(
  "careerSearchCurrentOwner and applyCareerSearchCommand block quarantined, report-carryover, minor-signaled, and failed-age-check accounts under network_service FORCE RLS",
  async () => {
    const url = await migratedDb("network_career_search_safety");
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 10, 12, 17));
    const app = APPS.career;
    const store = new PgPeopleStore(sql);
    const accounts = new Accounts(store, { hashKey: "career-search-safety-key", now: () => clock.now(), apps: id => APPS[id], sql });

    try {
      const makeMember = async (e164: string, name: string) => {
        expect(await accounts.invite(app, e164)).toBeTruthy();
        const res = await accounts.join(app, { e164, personId: null }, {
          firstName: name,
          age: 29,
          homeCity: "nyc",
          consent: { sms: true, wording: app.consent.text },
        });
        if (!res.ok) throw new Error(`join failed: ${res.error}`);
        const person = await accounts.personFor(e164);
        if (!person) throw new Error("missing person");
        await sql`insert into network.members (app_id, id, person_id, name, age, home_city, home_area, account_status, opted_out, participation_state, prefs, joined_at)
          values (${app.id}, ${res.membership.memberId}, ${person.id}::uuid, ${name}, 29, 'nyc', 'Brooklyn', 'active', false, 'normal',
            ${{ categoriesOptIn: ["professional"] }}::jsonb, ${new Date(clock.now())})
          on conflict (app_id, id) do update set person_id = excluded.person_id, account_status = 'active', opted_out = false, prefs = excluded.prefs`;
        return { e164, memberId: res.membership.memberId, personId: person.id };
      };

      const clean = await makeMember("+12125550801", "Clean");
      const quarantined = await makeMember("+12125550802", "Quarantined");
      const minorSignaled = await makeMember("+12125550803", "MinorSig");
      const ageFailed = await makeMember("+12125550804", "AgeFailed");
      const reportCarry = await makeMember("+12125550805", "ReportCarry");
      const ageCarry = await makeMember("+12125550806", "AgeCarry");
      const clearedQuarantine = await makeMember("+12125550807", "ClearedQ");

      clock.advance(MINUTE);
      const now = clock.now();

      await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at)
        values (${quarantined.personId}, 'severe_safety', 'love', true, ${now})`;
      await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at, cleared_at)
        values (${clearedQuarantine.personId}, 'resolved', 'love', true, ${now - HOUR}, ${now})`;
      await sql`insert into platform.person_minor_signals (person_id, at)
        values (${minorSignaled.personId}::uuid, ${new Date(now)})`;
      await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values (${app.id}, ${`${ageFailed.memberId}:verify:age`}, ${ageFailed.memberId}, 'fact', 'Age check failed', array['verify:age:fail']::text[], 'agent_private', 'said', 'staff', 1, 'confirmed', ${new Date(now)})`;
      await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
        values (${app.id}, 'career:nyc', ${randomUUID()}, ${reportCarry.personId}::uuid)`;
      await sql`insert into platform.age_check_carryovers (person_id, app_id)
        values (${ageCarry.personId}::uuid, ${app.id})`;

      const cmd = careerSearchCommand("CAREER JOB SEARCH data analyst; level 2; minimum $85k; mode remote; skills sql=3")!;
      expect(cmd.kind).toBe("draft");

      const asService = <T>(fn: (tx: SQL) => Promise<T>) => sql.begin(async tx => {
        await tx`set local role network_service`;
        await tx`select set_config('app.app_id', ${app.id}, true)`;
        return fn(tx);
      });

      // Clean adult and cleared-quarantine adult succeed under network_service FORCE RLS.
      expect(await asService(tx => careerSearchCurrentOwner(tx, accounts, { app, memberId: clean.memberId, e164: clean.e164 }))).toBe(true);
      expect(await asService(tx => careerSearchCurrentOwner(tx, accounts, { app, memberId: clearedQuarantine.memberId, e164: clearedQuarantine.e164 }))).toBe(true);
      const cleanDraft = await asService(tx => applyCareerSearchCommand(tx, accounts, { app, memberId: clean.memberId, e164: clean.e164 }, cmd, now, now));
      expect(cleanDraft).toContain("CONFIRM CAREER JOB SEARCH");

      // Every safety/age-restricted member must be denied both owner check and command execution under RLS.
      for (const [label, member] of [
        ["quarantine", quarantined],
        ["minor_signal", minorSignaled],
        ["verify_age_fail", ageFailed],
        ["report_carryover", reportCarry],
        ["age_check_carryover", ageCarry],
      ] as const) {
        const owner = { app, memberId: member.memberId, e164: member.e164 };
        expect(await asService(tx => careerSearchCurrentOwner(tx, accounts, owner)), label).toBe(false);
        expect(await asService(tx => applyCareerSearchCommand(tx, accounts, owner, cmd, now, now)), label).toBeUndefined();
      }
    } finally {
      await sql.close();
      await dropDb(url);
    }
  },
  60_000,
);
