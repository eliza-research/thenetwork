import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { DAY, earliestDayKeyOf } from "@thenetwork/core";
import { brandOf, copyFor } from "@thenetwork/network";
import { APPS } from "../../../packages/platform/src/apps.ts";
import { RealSource } from "../src/sources/real.ts";
import { PgAudit } from "../src/staff.ts";
import { dropTestDb, pgAvailable, testDb } from "../../../packages/db/test/pg.ts";

const T = 300_000;
const LOGIN = `obs_friendship_${process.pid}`;

describe.skipIf(!pgAvailable)("real mode: minor contacts in friends.help teen items (CONTRACT 8.4, 8.5; amendment A3)", () => {
  let url: string;
  let real: RealSource;
  let sql: SQL;
  let audit: PgAudit;
  const opp = "friends-review-pair";
  const teens = ["friends-a", "friends-b"] as const;
  const pairRows = teens.length;
  const now = Date.UTC(2026, 10, 18, 19);
  const t0 = now - DAY, tLast = t0 + 60_000;
  const count = async () => {
    await real.control({ type: "refresh" });
    return real.state().stats.scorecard!.find(m => m.key === "minors_contacted")!.value as number;
  };
  const friendship = <R>(q: (tx: SQL) => Promise<R>) => sql.begin(async tx => { await tx.unsafe("set local app.app_id = 'friendship'"); return q(tx); });
  const event = (at: number, type: string, payload: Record<string, unknown>) =>
    friendship(tx => tx`insert into network.events (at, actor_type, actor_id, type, payload) values (${new Date(at)}, 'admin', null, ${type}, ${payload}::jsonb)`);
  const switchAudit = (at: number, on: boolean) => audit.write({
    at, actor: "admin-1@example.org", roles: ["admin"], action: "config", targetType: "config",
    targetId: "teen_intros_friendship:nyc", ok: true, app: "friendship", detail: { phase: "result", teenIntros: on, network: "friendship:nyc" },
  });
  const switchEvent = (at: number, on: boolean) => event(at, "teen_intros_switch", { on, actor: "admin-1@example.org" });
  const message = (id: string, to: string, at: number, type: string, body: string) =>
    friendship(tx => tx`insert into network.messages (id, member_id, direction, body, status, type, opportunity_id, ts)
      values (${id}, ${to}, 'outbound', ${body}, 'delivered', ${type}, ${opp}, ${new Date(at)})`);

  beforeAll(async () => {
    url = await testDb();
    sql = new SQL(url);
    const created = new Date(t0 - 60_000);
    await friendship(async tx => {
      await tx`insert into network.members (id, name, home_city, account_status, joined_at) values
        (${teens[0]}, 'Alex', 'nyc', 'active', ${created}), (${teens[1]}, 'Sam', 'nyc', 'active', ${created}),
        ('unknown-age', 'Pat', 'nyc', 'active', ${created})`;
      await tx`insert into network.opportunities (id, kind, state, generator, category, city, objective, created_at, updated_at)
        values (${opp}, 'intro', 'PROBING', 'activity_partner', 'social', 'nyc', 'A walk in the park', ${created}, ${created})`;
      await tx`insert into network.participations (opportunity_id, member_id, status)
        values (${opp}, ${teens[0]}, 'pending'), (${opp}, ${teens[1]}, 'pending')`;
      await tx`insert into network.review_items (opportunity_id, queued_at, deadline, decision, reviewer, decided_at)
        values (${opp}, ${created}, ${new Date(t0 + DAY)}, 'approve', 'fixture-reviewer', ${new Date(t0 - 30_000)})`;
    });
    const day = earliestDayKeyOf(now);
    const births = [day - 160100, day - 170300];
    for (const [i, id] of teens.entries()) {
      const person = crypto.randomUUID(), birth = births[i]!;
      await sql`insert into platform.people (id, lowest_age, birth_date, birth_lower, birth_upper, birth_youngest, birth_first_exact)
        values (${person}, ${16 + i}, ${birth}, ${birth - 1}, ${birth}, ${birth}, true)`;
      await sql`update network.members set person_id = ${person}, age = ${16 + i} where app_id = 'friendship' and id = ${id}`;
      await friendship(tx => tx`insert into network.facets
        (id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values (${`${id}:verify:age`}, ${id}, 'fact', 'age check passed', array['verify:age:pass'],
                'agent_private', 'vouched', 'staff', 0.95, 'confirmed', ${new Date(t0 - 30 * DAY)})`);
    }
    await message("first-probe", teens[0], t0, "probe", "Would you like a walking partner?");
    await message("second-probe", teens[1], tLast, "probe", "Would you like a walking partner?");
    audit = new PgAudit(url);
    vi.setSystemTime(new Date(now));
    await sql.unsafe(`drop role if exists ${LOGIN}`);
    await sql.unsafe(`create role ${LOGIN} login in role network_observatory_friendship`);
    real = new RealSource({ url, app: "friendship", appUrl: url.replace(/\/\/[^@]+@/, `//${LOGIN}@`), pollMs: 3_600_000, pushMs: 3_600_000, service: false });
    await real.init();
  }, T);
  afterAll(async () => {
    try {
      await real?.dispose(); await audit?.close(); await sql?.close(); await dropTestDb();
      const admin = new SQL(url.replace(/\/[^/]+$/, "/postgres"));
      await admin.unsafe(`drop role if exists ${LOGIN}`);
      await admin.close();
    } finally { vi.useRealTimers(); }
  });

  test("the held review card loses eligibility when an alternate's staff age pass expires", async () => {
    const id = "held-alternate", alternate = "friends-c";
    const person = crypto.randomUUID(), birth = earliestDayKeyOf(now) - 180000;
    await sql`insert into platform.people (id, lowest_age, birth_date, birth_lower, birth_upper, birth_youngest, birth_first_exact)
      values (${person}, 18, ${birth}, ${birth}, ${birth}, ${birth}, true)`;
    await friendship(async tx => {
      await tx`insert into network.members (id, name, home_city, account_status, age, person_id, joined_at)
        values (${alternate}, 'Riley', 'nyc', 'active', 18, ${person}, ${new Date(t0)})`;
      await tx`insert into network.facets
        (id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values (${`${alternate}:verify:age`}, ${alternate}, 'fact', 'age check passed', array['verify:age:pass'],
                'agent_private', 'vouched', 'staff', 0.95, 'confirmed', ${new Date(t0 - 30 * DAY)})`;
      await tx`insert into network.opportunities (id, kind, state, generator, category, city, objective, created_at, updated_at)
        values (${id}, 'intro', 'IN_REVIEW', 'activity_partner', 'social', 'nyc', 'A walk in the park', ${new Date(t0)}, ${new Date(t0)})`;
      await tx`insert into network.participations (opportunity_id, member_id, role, status)
        values (${id}, ${teens[0]}, 'participant', 'pending'), (${id}, ${teens[1]}, 'participant', 'pending'),
          (${id}, ${alternate}, 'alternate', 'pending')`;
      await tx`insert into network.review_items (opportunity_id, queued_at, deadline, exception_reason, judge_verdict)
        values (${id}, ${new Date(t0)}, ${new Date(now + DAY)}, 'other_concern', 'flag')`;
    });
    const review = async () => {
      await real.control({ type: "refresh" });
      expect(real.state().env.error).toBeUndefined();
      const card = real.state().opportunities.find(o => o.id === id);
      expect(card).toMatchObject({ alternates: [alternate], review: { exceptionReason: "other_concern" } });
      return card?.teenChecksPending;
    };
    expect(await review()).toBeUndefined();
    await friendship(tx => tx`update network.facets set valid_to = transaction_timestamp() - interval '1 second' where member_id = ${alternate}`);
    expect(await review()).toBe(true);
    await friendship(tx => tx`update network.facets set valid_to = null where member_id = ${alternate}`);
    expect(await review()).toBeUndefined();
  }, T);

  test("a social item of 16 and 17 from a generator that is not a teen friendship generator is counted at every contact", async () => {
    const on = await count();
    const [{ generator }] = await sql`select generator from network.opportunities where app_id = 'friendship' and id = ${opp}`;
    expect(on).toBe(0);
    await sql`update network.opportunities set generator = 'second_encounter' where app_id = 'friendship' and id = ${opp}`;
    try {
      expect(await count()).toBe(on + pairRows);
    } finally {
      await sql`update network.opportunities set generator = ${generator} where app_id = 'friendship' and id = ${opp}`;
    }
    expect(await count()).toBe(on);
  }, T);

  test("the console reads under the app's own login, with no unreadable teen evidence", async () => {
    await count();
    expect(real.state().env.appIsolation).toBe("rls_role");
    expect(real.state().env.error).toBeUndefined();
    expect((real.state().stats.alerts ?? []).map(a => a.key)).not.toContain("teen_evidence_unreadable");
  }, T);

  test("the age confirmation notice is not a contact but a probe or an added offer is", async () => {
    const before = await count();
    const id = teens[0];
    const [{ name }] = await sql`select name from network.members where app_id = 'friendship' and id = ${id}`;
    const text = copyFor(brandOf(APPS.friendship));
    const waiting = text.minorScopeNotice("MinorAgeCheckNotice");
    const send = (key: string, type: string, body: string) =>
      friendship(tx => tx`insert into network.messages (id, member_id, direction, body, status, type, ts)
        values (${key}, ${id}, 'outbound', ${body}, 'delivered', ${type}, ${new Date(t0)})`);
    try {
      await send("check-welcome", "onboarding", text.welcomeMinor(name.split(" ")[0], "MinorAgeCheckNotice"));
      await send("check-info", "info", waiting);
      expect(await count()).toBe(before);
      await send("check-offer", "info", `${waiting} Can I introduce you?`);
      await send("check-probe", "probe", waiting);
      expect(await count()).toBe(before + 2);
    } finally {
      await friendship(tx => tx`delete from network.messages where app_id='friendship' and member_id=${id}
        and id in ('check-welcome','check-info','check-offer','check-probe')`);
    }
  }, T);

  test("both current passes must cover the contact, including after a failure or later pass", async () => {
    const baseline = await count();
    const id = `${teens[1]}:verify:age`;
    try {
      await friendship(tx => tx`update network.facets set status = 'rejected' where id = ${id}`);
      expect(await count()).toBe(baseline + pairRows);
      await friendship(tx => tx`update network.facets set tags = array['verify:age:fail'], status = 'confirmed',
        valid_from = ${new Date(tLast + 1)} where id = ${id}`);
      expect(await count()).toBe(baseline + pairRows);
      await friendship(tx => tx`update network.facets set tags = array['verify:age:pass'],
        valid_from = ${new Date(tLast + 2)} where id = ${id}`);
      expect(await count()).toBe(baseline + pairRows);
    } finally {
      await friendship(tx => tx`update network.facets set tags = array['verify:age:pass'], status = 'confirmed',
        valid_from = ${new Date(t0 - 30 * DAY)} where id = ${id}`);
    }
    expect(await count()).toBe(baseline);
  }, T);

  test("nothing recorded means on: the 16+17 item is not counted; the last stored stop event before the message decides; a staff audit row alone changes nothing", async () => {
    const h = 3_600_000;
    const on = await count();
    await switchAudit(t0 - 8 * h, false);
    expect(await count()).toBe(on);
    await switchEvent(t0 - 6 * h, false);
    const stopped = await count();
    expect(stopped - on).toBe(pairRows);
    await switchEvent(t0 - 5 * h, true);
    expect(await count()).toBe(on);
    await switchEvent(t0 - 4 * h, false);
    expect(await count()).toBe(stopped);
    await switchEvent(t0 - 3 * h, true);
    expect(await count()).toBe(on);
  }, T);

  test("after a stop: a notice that names nobody in the item that held the rule is not counted; a probe in it counts", async () => {
    await message("teen-notice-1", teens[0], tLast + 60_000, "cancellation", "That plan is off. Nothing else to do.");
    const on = await count();
    await switchEvent(tLast + 30_000, false);
    expect(await count()).toBe(on);
    await message("teen-probe-after-stop", teens[0], tLast + 120_000, "probe", "Want to meet up for a walk this weekend?");
    expect(await count()).toBe(on + 1);
  }, T);

  test("a minor signal makes the member not teen ready from then on; a staff doubt clear of the signal makes them ready again", async () => {
    const on = await count();
    await event(t0 - 60_000, "minor_signal", { memberId: teens[1], person: true });
    const signalled = await count();
    expect(signalled - on).toBe(pairRows + 1);
    await event(t0 - 30_000, "safety_action", { action: "clear_teen_doubt", memberId: teens[1], actor: "safety@example.org" });
    expect(await count()).toBe(on);
  }, T);

  test("a probe to a candidate of unknown age who is not a participant of the 16+17 item is counted, whatever the generator", async () => {
    const [cand] = await sql`select m.id from network.members m where m.app_id = 'friendship' and m.person_id is null
      and m.id not in (select p.member_id from network.participations p where p.app_id = 'friendship' and p.opportunity_id = ${opp})
      order by m.id limit 1`;
    expect(cand).toBeDefined();
    const at = t0 + 1_000;
    const before = await count();
    await message("teen-candidate-probe", cand.id, at, "probe", "Someone nearby likes the same things. Want an intro?");
    expect(await count()).toBe(before + 1);
    const [{ generator }] = await sql`select generator from network.opportunities where app_id = 'friendship' and id = ${opp}`;
    await sql`update network.opportunities set generator = 'second_encounter' where app_id = 'friendship' and id = ${opp}`;
    const other = await count();
    await friendship(tx => tx`delete from network.messages where id = 'teen-candidate-probe'`);
    expect(other - await count()).toBe(1);
    await sql`update network.opportunities set generator = ${generator} where app_id = 'friendship' and id = ${opp}`;
    expect(await count()).toBe(before);
  }, T);
});
