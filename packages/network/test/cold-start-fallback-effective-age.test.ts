import { DAY, HOUR, SimClock } from "@thenetwork/core";
import { SQL } from "@thenetwork/core/runtime/postgres";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { dropTestDb, pgAvailable, testDb } from "../../db/test/pg.ts";
import { simulatedServiceJudge } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { seedCity } from "../db/city-seed.ts";
import { NetworkService } from "../service/service.ts";

const PG_TIMEOUT = 60_000;

function birthColumnsForAge(ageYears: number, nowMs: number) {
  const d = new Date(nowMs);
  const key = (d.getUTCFullYear() - ageYears) * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
  return {
    ab_birth_date: key,
    ab_birth_lower: key - 1,
    ab_birth_upper: key,
    ab_birth_youngest: key,
    ab_floor_birth_lower: null,
    ab_floor_birth_upper: null,
    ab_floor_birth_youngest: null,
    ab_signup_minor_cap: null as number | null,
  };
}

describe("cold-start external fallback and shared-event peer notices enforce effectiveAgeOf", () => {
  const NOW = Date.UTC(2026, 11, 15, 16, 0, 0);

  function makeFallbackHarness(
    rows: Record<string, unknown>[],
    appId: "love" | "friendship" | "ntwrk" = "love",
    exchangeItems: Record<string, unknown>[] = [],
  ) {
    const clock = new SimClock(NOW);
    const queries: string[] = [];
    const scoreCalls: Array<{ memberId: string; memberAge: number; domain: string; kind: string }> = [];
    const fetchCalls: Array<{ memberId: string; memberAge: number; domain: string; kind?: string }> = [];
    const supplyGaps: Array<{ appId?: string; domain: string; distinctAdults: number }> = [];
    let ticketCalls = 0;

    const fakeTx = (async (strings: TemplateStringsArray) => {
      const q = strings.join(" ").toLowerCase();
      queries.push(q);
      if (q.includes("from network.members m") && q.includes("platform.matching_ages")) {
        return rows;
      }
      if (q.includes("from network.exchange_items")) {
        return exchangeItems;
      }
      return [];
    }) as unknown as SQL;

    const fakeRt = {
      id: `${appId}:nyc`,
      city: "nyc",
      app: { id: appId },
      net: {
        opps: new Map(),
        quietProactiveEnabled: () => false,
      },
      scoped: async <T>(fn: (tx: SQL) => Promise<T>) => fn(fakeTx),
    };

    const fakeService = {
      clock,
      env: {},
      sql: fakeTx,
      log: () => {},
      externalFallbackEnabled: () => true,
      fallbackDomainAndKind: (NetworkService.prototype as unknown as {
        fallbackDomainAndKind(a: string, minor: boolean): { domain: string; kind: string };
      }).fallbackDomainAndKind,
      meetup: {
        listActiveVenues: async () => [],
        listMatchmakerPersonas: async () => [],
        listEligibleExternalProspects: async () => [],
        countOpenSourcingTickets: async () => {
          ticketCalls += 1;
          return 0;
        },
        upsertExternalEvent: async () => {},
        upsertSourcingTicket: async () => ({ ok: true }),
      },
      fallback: {
        estimateBestExternalRecScore: async (req: { memberId: string; memberAge: number; domain: string; kind: string }) => {
          scoreCalls.push({
            memberId: req.memberId,
            memberAge: req.memberAge,
            domain: req.domain,
            kind: req.kind,
          });
          return 0;
        },
        fetchRecommendations: async (_tx: unknown, req: { memberId: string; memberAge: number; domain: string; kind?: string }) => {
          fetchCalls.push({
            memberId: req.memberId,
            memberAge: req.memberAge,
            domain: req.domain,
            kind: req.kind,
          });
          return undefined;
        },
      },
      emitSupplyGap: async (gap: { appId?: string; domain: string; distinctAdults: number }) => {
        supplyGaps.push(gap);
      },
    };

    return {
      queries,
      scoreCalls,
      fetchCalls,
      supplyGaps,
      getTicketCalls: () => ticketCalls,
      run: () => NetworkService.prototype.proactiveColdStartFallbackTick.call(fakeService, fakeRt as never),
    };
  }

  test("signup_minor_cap forces minor routing and skips adult sourcing tickets", async () => {
    const base = birthColumnsForAge(19, NOW);
    const h = makeFallbackHarness([{
      id: "m_capped",
      person_id: "p_capped",
      age: 22,
      matching_age: 22,
      age_missing: false,
      home_area: "Williamsburg",
      joined_at: new Date(NOW - 72 * HOUR),
      prefs: null,
      minor_signal_at: null,
      age_conflict: false,
      banned: false,
      staff_held: false,
      report_held: false,
      ...base,
      ab_signup_minor_cap: 16,
    }], "love");

    await h.run();
    expect(h.scoreCalls).toEqual([{
      memberId: "m_capped",
      memberAge: 16,
      domain: "friendship",
      kind: "ExtPublicMunicipalEvent",
    }]);
    expect(h.getTicketCalls()).toBe(0);
    expect(h.queries.some(q => q.includes("age_missing") && q.includes("not coalesce(a.signup_age_observed, false)"))).toBe(true);
  });

  test("birth readings indicating age 16 override stale adult row age", async () => {
    const h = makeFallbackHarness([{
      id: "m_young",
      person_id: "p_young",
      age: 22,
      matching_age: 22,
      age_missing: false,
      home_area: "Williamsburg",
      joined_at: new Date(NOW - 72 * HOUR),
      prefs: null,
      minor_signal_at: null,
      age_conflict: false,
      banned: false,
      staff_held: false,
      report_held: false,
      ...birthColumnsForAge(16, NOW),
    }], "love");

    await h.run();
    expect(h.scoreCalls).toEqual([{
      memberId: "m_young",
      memberAge: 16,
      domain: "friendship",
      kind: "ExtPublicMunicipalEvent",
    }]);
    expect(h.getTicketCalls()).toBe(0);
  });

  test("age_missing excludes the member instead of falling back to raw age", async () => {
    const h = makeFallbackHarness([{
      id: "m_missing",
      person_id: null,
      age: 25,
      matching_age: 25,
      age_missing: true,
      home_area: "Williamsburg",
      joined_at: new Date(NOW - 72 * HOUR),
      prefs: null,
      minor_signal_at: null,
      age_conflict: false,
      banned: false,
      staff_held: false,
      report_held: false,
      ...birthColumnsForAge(25, NOW),
    }], "love");

    const delivered = await h.run();
    expect(delivered).toBe(0);
    expect(h.scoreCalls).toEqual([]);
    expect(h.getTicketCalls()).toBe(0);
  });

  test("proposeWarmSharedExternalEventPeers filters effective minors and requires two verified adults before notifying", async () => {
    const notified: string[] = [];
    const queries: string[] = [];
    const makePeerRunner = (rows: Record<string, unknown>[]) => {
      const fakeTx = Object.assign(async (strings: TemplateStringsArray) => {
        const q = strings.join(" ").toLowerCase();
        queries.push(q);
        return q.includes("set_config") ? [] : rows;
      }, { array: (v: unknown) => v }) as unknown as SQL;
      const fakeRt = {
        city: "nyc",
        app: { id: "friendship" },
        net: { quietProactiveEnabled: () => false },
        scoped: async <T>(fn: (tx: SQL) => Promise<T>) => fn(fakeTx),
      };
      const fakeSvc = {
        clock: new SimClock(NOW),
        fallback: {
          findWarmSharedExternalEventPeers: async () => [{ recId: "ev1", memberIds: ["m1", "m2"] }],
        },
        notify: {
          add: async (item: { personId: string }) => {
            notified.push(item.personId);
            return { created: true };
          },
        },
      };
      return () => (NetworkService.prototype as unknown as {
        proposeWarmSharedExternalEventPeers(rt: unknown): Promise<number>;
      }).proposeWarmSharedExternalEventPeers.call(fakeSvc, fakeRt);
    };

    const mixedCount = await makePeerRunner([
      {
        id: "m1",
        person_id: "p1",
        age: 29,
        matching_age: 29,
        age_missing: false,
        age_conflict: false,
        ...birthColumnsForAge(29, NOW),
      },
      {
        id: "m2",
        person_id: "p2",
        age: 22,
        matching_age: 22,
        age_missing: false,
        age_conflict: false,
        ...birthColumnsForAge(19, NOW),
        ab_signup_minor_cap: 16,
      },
    ])();
    expect(mixedCount).toBe(0);
    expect(notified).toEqual([]);
    expect(queries.some(q => q.includes("age_missing") && q.includes("not coalesce(a.signup_age_observed, false)"))).toBe(true);

    const adultCount = await makePeerRunner([
      {
        id: "m1",
        person_id: "p1",
        age: 29,
        matching_age: 29,
        age_missing: false,
        age_conflict: false,
        ...birthColumnsForAge(29, NOW),
      },
      {
        id: "m2",
        person_id: "p2",
        age: 31,
        matching_age: 31,
        age_missing: false,
        age_conflict: false,
        ...birthColumnsForAge(31, NOW),
      },
    ])();
    expect(adultCount).toBe(2);
    expect(notified).toEqual(["p1", "p2"]);
  });

  test("ntwrk stale exchange fallback enforces effectiveAgeOf and isAgeSafeForFallback", async () => {
    const staleItem = (id: string, ref: string, memberId: string) => ({
      id,
      ref,
      app_id: "ntwrk",
      member_id: memberId,
      side: "seeking",
      category: "items",
      sub_category: "items_general",
      mode: "free",
      title: "Road bike",
      summary: "Looking for a commuter road bike",
      city: "nyc",
      neighborhood: "Williamsburg",
      price_cents: null,
      tags: ["bike"],
      shared_roommate_gender_pref: null,
      status: "active",
      renewal_count: 0,
      expires_at: new Date(NOW + 7 * DAY),
      created_at: new Date(NOW - 48 * HOUR),
      updated_at: new Date(NOW - 48 * HOUR),
    });

    const h = makeFallbackHarness(
      [
        {
          id: "m_cap",
          person_id: "p_cap",
          age: 22,
          matching_age: 22,
          age_missing: false,
          home_area: "Williamsburg",
          joined_at: new Date(NOW - 2 * HOUR),
          prefs: null,
          minor_signal_at: null,
          age_conflict: false,
          banned: false,
          staff_held: false,
          report_held: false,
          ...birthColumnsForAge(19, NOW),
          ab_signup_minor_cap: 16,
        },
        {
          id: "m_missing",
          person_id: null,
          age: 25,
          matching_age: 25,
          age_missing: true,
          home_area: "Williamsburg",
          joined_at: new Date(NOW - 2 * HOUR),
          prefs: null,
          minor_signal_at: null,
          age_conflict: false,
          banned: false,
          staff_held: false,
          report_held: false,
          ...birthColumnsForAge(25, NOW),
        },
        {
          id: "m_conflict",
          person_id: "p_conflict",
          age: 28,
          matching_age: 28,
          age_missing: false,
          home_area: "Williamsburg",
          joined_at: new Date(NOW - 2 * HOUR),
          prefs: null,
          minor_signal_at: null,
          age_conflict: true,
          banned: false,
          staff_held: false,
          report_held: false,
          ...birthColumnsForAge(28, NOW),
        },
        {
          id: "m_adult",
          person_id: "p_adult",
          age: 29,
          matching_age: 29,
          age_missing: false,
          home_area: "Williamsburg",
          joined_at: new Date(NOW - 2 * HOUR),
          prefs: null,
          minor_signal_at: null,
          age_conflict: false,
          banned: false,
          staff_held: false,
          report_held: false,
          ...birthColumnsForAge(29, NOW),
        },
      ],
      "ntwrk",
      [
        staleItem("00000000-0000-4000-8000-000000000001", "EX-AAAAAAAAAAAA", "m_cap"),
        staleItem("00000000-0000-4000-8000-000000000002", "EX-BBBBBBBBBBBB", "m_missing"),
        staleItem("00000000-0000-4000-8000-000000000003", "EX-CCCCCCCCCCCC", "m_conflict"),
        staleItem("00000000-0000-4000-8000-000000000004", "EX-DDDDDDDDDDDD", "m_adult"),
      ],
    );

    await h.run();
    expect(h.fetchCalls).toEqual([{
      memberId: "m_adult",
      memberAge: 29,
      domain: "exchange",
      kind: "ExtClassifiedExchange",
    }]);
    expect(h.supplyGaps).toEqual([expect.objectContaining({
      appId: "ntwrk",
      domain: "exchange",
      distinctAdults: 1,
    })]);
  });
});

describe.skipIf(!pgAvailable)("cold-start fallback and peer notices PostgreSQL integration", () => {
  const NOW = Date.UTC(2026, 11, 15, 16, 0, 0);
  let dbUrl = "";
  let sql!: SQL;

  beforeAll(async () => {
    dbUrl = await testDb();
    sql = new SQL({ url: dbUrl, max: 4 });
    await seedCity(sql, "sf");
  }, PG_TIMEOUT);

  afterAll(async () => {
    await sql?.close();
    if (dbUrl) await dropTestDb();
  });

  test("proactiveColdStartFallbackTick evaluates app.age_as_of signup_minor_cap, SQL age_missing, and ntwrk stale exchange filtering against PostgreSQL", async () => {
    const clock = new SimClock(NOW);
    const svc = new NetworkService({
      url: dbUrl,
      clock,
      env: {
        PLATFORM_ENV: "dev",
        NETWORK_EXTERNAL_FALLBACK: "1",
      },
      networks: [{ id: "love:sf" }, { id: "ntwrk:sf" }],
      reviewJudge: simulatedServiceJudge({ exceptions: true }),
      notify: false,
      log: () => {},
    });
    await svc.start();
    try {
      const loveRt = svc.runtimeFor("love")!;
      const ntwrkRt = svc.runtimeFor("ntwrk")!;

      const loveCap = await svc.accounts.join(APPS.love, { e164: "+14155550101", personId: null }, {
        firstName: "CapLove", age: 22, homeCity: "sf", neighborhood: "Hayes Valley", consent: { sms: true, wording: APPS.love.consent.text },
      });
      const loveMissing = await svc.accounts.join(APPS.love, { e164: "+14155550102", personId: null }, {
        firstName: "MissLove", age: 25, homeCity: "sf", neighborhood: "Hayes Valley", consent: { sms: true, wording: APPS.love.consent.text },
      });
      const exCap = await svc.accounts.join(APPS.ntwrk, { e164: "+14155550103", personId: null }, {
        firstName: "CapEx", age: 22, homeCity: "sf", neighborhood: "Hayes Valley", consent: { sms: true, wording: APPS.ntwrk.consent.text },
      });
      const exMissing = await svc.accounts.join(APPS.ntwrk, { e164: "+14155550105", personId: null }, {
        firstName: "MissEx", age: 25, homeCity: "sf", neighborhood: "Hayes Valley", consent: { sms: true, wording: APPS.ntwrk.consent.text },
      });
      const exAdult = await svc.accounts.join(APPS.ntwrk, { e164: "+14155550104", personId: null }, {
        firstName: "AdultEx", age: 29, homeCity: "sf", neighborhood: "Hayes Valley", consent: { sms: true, wording: APPS.ntwrk.consent.text },
      });
      expect(loveCap.ok && loveMissing.ok && exCap.ok && exMissing.ok && exAdult.ok).toBe(true);
      if (!loveCap.ok || !loveMissing.ok || !exCap.ok || !exMissing.ok || !exAdult.ok) return;

      // Eligible date is after SimClock NOW (2026-12-15) and before wall-clock transaction_timestamp(),
      // so signup_minor_cap=16 only triggers if rt.scoped applies set_config('app.age_as_of', ..., true)
      // inside the same transaction as the select.
      const eligibleAt = new Date(NOW + 2 * DAY);
      const joinedAt = new Date(NOW - 72 * HOUR);

      await sql`
        insert into platform.signup_eligibility (person_id, initial_minor_age, eligible_at)
        values
          (${loveCap.membership.personId}::uuid, 16, ${eligibleAt}),
          (${exCap.membership.personId}::uuid, 16, ${eligibleAt})
        on conflict (person_id) do update
          set initial_minor_age = excluded.initial_minor_age,
              eligible_at = excluded.eligible_at
      `;
      await sql`
        update platform.people
        set lowest_age = null, birth_date = null, birth_lower = null, birth_upper = null, birth_youngest = null
        where id in (${loveMissing.membership.personId}::uuid, ${exMissing.membership.personId}::uuid)
      `;
      await sql`delete from platform.signup_eligibility where person_id in (${loveMissing.membership.personId}::uuid, ${exMissing.membership.personId}::uuid)`;
      await sql`
        update network.members
        set joined_at = ${joinedAt}, account_status = 'active', opted_out = false
        where id in (${loveCap.membership.memberId}, ${loveMissing.membership.memberId}, ${exCap.membership.memberId}, ${exMissing.membership.memberId}, ${exAdult.membership.memberId})
      `;

      // Verify directly against PostgreSQL that the exact SQL age_missing predicate returns
      // strict boolean true (not SQL NULL) even when the left join to platform.matching_ages
      // produces an unmatched NULL row.
      const [unmatchedRow] = await loveRt.scoped(tx => tx<{ age_missing: boolean | null }[]>`
        select ((m.age is null or p.id is null or p.lowest_age is null) and a.birth_date is null and not coalesce(a.signup_age_observed, false)) as age_missing
        from network.members m
        left join (select * from platform.matching_ages where false) a on a.app_id = m.app_id and a.member_id = m.id
        left join platform.people p on p.id = m.person_id
        where m.app_id = 'love' and m.id = ${loveMissing.membership.memberId}
      `);
      expect(unmatchedRow?.age_missing).toBe(true);

      const scoreCalls: Array<{ memberId: string; memberAge: number; domain: string; kind: string }> = [];
      const fetchCalls: Array<{ memberId: string; memberAge: number; domain: string; kind?: string }> = [];
      let ticketCalls = 0;
      const origScore = svc.fallback.estimateBestExternalRecScore.bind(svc.fallback);
      const origFetch = svc.fallback.fetchRecommendations.bind(svc.fallback);
      const origTickets = svc.meetup.countOpenSourcingTickets.bind(svc.meetup);
      svc.fallback.estimateBestExternalRecScore = async req => {
        scoreCalls.push({ memberId: req.memberId, memberAge: req.memberAge, domain: req.domain, kind: req.kind ?? "" });
        return origScore(req);
      };
      svc.fallback.fetchRecommendations = async (tx, req) => {
        fetchCalls.push({ memberId: req.memberId, memberAge: req.memberAge, domain: req.domain, kind: req.kind });
        return origFetch(tx, req);
      };
      svc.meetup.countOpenSourcingTickets = async (appId, memberId) => {
        ticketCalls += 1;
        return origTickets(appId, memberId);
      };

      await svc.proactiveColdStartFallbackTick(loveRt);
      expect(scoreCalls).toEqual([{
        memberId: loveCap.membership.memberId,
        memberAge: 16,
        domain: "friendship",
        kind: "ExtPublicMunicipalEvent",
      }]);
      expect(scoreCalls.some(c => c.memberId === loveMissing.membership.memberId)).toBe(false);
      expect(ticketCalls).toBe(0);

      // Stale exchange items on ntwrk: only the verified adult's item should trigger exchange fallback.
      await ntwrkRt.scoped(async tx => {
        await tx`
          insert into network.exchange_items (
            id, ref, app_id, member_id, side, category, sub_category, mode,
            title, summary, city, neighborhood, price_cents, tags, status, expires_at, created_at, updated_at
          )
          values
            ('10000000-0000-4000-8000-000000000001'::uuid, 'EX-EFGHABCDIJKL', 'ntwrk', ${exCap.membership.memberId},
              'seeking', 'items', 'items_general', 'free', 'Commuter bike', 'Looking for a bike', 'sf', 'Hayes Valley',
              null, array['bike'], 'active', ${new Date(NOW + 7 * DAY)}, ${new Date(NOW - 48 * HOUR)}, ${new Date(NOW - 48 * HOUR)}),
            ('10000000-0000-4000-8000-000000000003'::uuid, 'EX-IJKLABCDMNOP', 'ntwrk', ${exMissing.membership.memberId},
              'seeking', 'items', 'items_general', 'free', 'Standing desk', 'Looking for a desk', 'sf', 'Hayes Valley',
              null, array['desk'], 'active', ${new Date(NOW + 7 * DAY)}, ${new Date(NOW - 48 * HOUR)}, ${new Date(NOW - 48 * HOUR)}),
            ('10000000-0000-4000-8000-000000000002'::uuid, 'EX-MNOPABCDIJKL', 'ntwrk', ${exAdult.membership.memberId},
              'seeking', 'items', 'items_general', 'free', 'Desk lamp', 'Looking for a lamp', 'sf', 'Hayes Valley',
              null, array['lamp'], 'active', ${new Date(NOW + 7 * DAY)}, ${new Date(NOW - 48 * HOUR)}, ${new Date(NOW - 48 * HOUR)})
        `;
      });

      fetchCalls.length = 0;
      await svc.proactiveColdStartFallbackTick(ntwrkRt);
      const exchangeCalls = fetchCalls.filter(c => c.domain === "exchange");
      expect(exchangeCalls).toEqual([{
        memberId: exAdult.membership.memberId,
        memberAge: 29,
        domain: "exchange",
        kind: "ExtClassifiedExchange",
      }]);
    } finally {
      await svc.close();
    }
  }, PG_TIMEOUT);

  test("proposeWarmSharedExternalEventPeers evaluates SQL age_missing and app.age_as_of against PostgreSQL before notifying", async () => {
    const clock = new SimClock(NOW);
    const svc = new NetworkService({
      url: dbUrl,
      clock,
      env: {
        PLATFORM_ENV: "dev",
        NETWORK_EXTERNAL_FALLBACK: "1",
      },
      networks: [{ id: "friendship:sf" }],
      reviewJudge: simulatedServiceJudge({ exceptions: true }),
      log: () => {},
    });
    await svc.start();
    try {
      const rt = svc.runtimeFor("friendship")!;
      const adult1 = await svc.accounts.join(APPS.friendship, { e164: "+14155550201", personId: null }, {
        firstName: "AdultOne", age: 29, homeCity: "sf", neighborhood: "Hayes Valley", consent: { sms: true, wording: APPS.friendship.consent.text },
      });
      const adult2 = await svc.accounts.join(APPS.friendship, { e164: "+14155550202", personId: null }, {
        firstName: "AdultTwo", age: 31, homeCity: "sf", neighborhood: "Hayes Valley", consent: { sms: true, wording: APPS.friendship.consent.text },
      });
      const capped = await svc.accounts.join(APPS.friendship, { e164: "+14155550203", personId: null }, {
        firstName: "CapPeer", age: 22, homeCity: "sf", neighborhood: "Hayes Valley", consent: { sms: true, wording: APPS.friendship.consent.text },
      });
      const missing = await svc.accounts.join(APPS.friendship, { e164: "+14155550204", personId: null }, {
        firstName: "MissPeer", age: 25, homeCity: "sf", neighborhood: "Hayes Valley", consent: { sms: true, wording: APPS.friendship.consent.text },
      });
      expect(adult1.ok && adult2.ok && capped.ok && missing.ok).toBe(true);
      if (!adult1.ok || !adult2.ok || !capped.ok || !missing.ok) return;

      await sql`
        insert into platform.signup_eligibility (person_id, initial_minor_age, eligible_at)
        values (${capped.membership.personId}::uuid, 16, ${new Date(NOW + 2 * DAY)})
        on conflict (person_id) do update
          set initial_minor_age = excluded.initial_minor_age,
              eligible_at = excluded.eligible_at
      `;
      await sql`
        update platform.people
        set lowest_age = null, birth_date = null, birth_lower = null, birth_upper = null, birth_youngest = null
        where id = ${missing.membership.personId}::uuid
      `;
      await sql`delete from platform.signup_eligibility where person_id = ${missing.membership.personId}::uuid`;
      await sql`
        update network.members
        set account_status = 'active', opted_out = false
        where id in (${adult1.membership.memberId}, ${adult2.membership.memberId}, ${capped.membership.memberId}, ${missing.membership.memberId})
      `;

      const savedAt = new Date(NOW - HOUR);
      await rt.scoped(async tx => {
        await tx`
          insert into network.external_rec_feedback (app_id, member_id, rec_id, provider, domain, city, tags, action, created_at)
          values
            ('friendship', ${adult1.membership.memberId}, 'rec_mixed_cap', 'luma', 'friendship', 'sf', array['hiking'], 'saved', ${savedAt}),
            ('friendship', ${capped.membership.memberId}, 'rec_mixed_cap', 'luma', 'friendship', 'sf', array['hiking'], 'saved', ${savedAt}),
            ('friendship', ${adult1.membership.memberId}, 'rec_mixed_missing', 'luma', 'friendship', 'sf', array['hiking'], 'saved', ${savedAt}),
            ('friendship', ${missing.membership.memberId}, 'rec_mixed_missing', 'luma', 'friendship', 'sf', array['hiking'], 'saved', ${savedAt}),
            ('friendship', ${adult1.membership.memberId}, 'rec_two_adults', 'luma', 'friendship', 'sf', array['hiking'], 'saved', ${savedAt}),
            ('friendship', ${adult2.membership.memberId}, 'rec_two_adults', 'luma', 'friendship', 'sf', array['hiking'], 'saved', ${savedAt})
        `;
      });

      const notified = await (svc as unknown as {
        proposeWarmSharedExternalEventPeers(runtime: unknown): Promise<number>;
      }).proposeWarmSharedExternalEventPeers(rt);
      expect(notified).toBe(2);

      const items = await sql<{ person_id: string; subject_id: string }[]>`
        select person_id::text as person_id, subject_id
        from notify.inbox_items
        where app_id = 'friendship' and event_type = 'shared_external_event_peer'
        order by subject_id asc
      `;
      expect(items).toEqual([
        { person_id: adult1.membership.personId, subject_id: `ext_peer:rec_two_adults:${adult1.membership.memberId}` },
        { person_id: adult2.membership.personId, subject_id: `ext_peer:rec_two_adults:${adult2.membership.memberId}` },
      ].sort((a, b) => a.subject_id.localeCompare(b.subject_id)));
    } finally {
      await svc.close();
    }
  }, PG_TIMEOUT);
});
