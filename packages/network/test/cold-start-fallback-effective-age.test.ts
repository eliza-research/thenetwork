import { HOUR, SimClock } from "@thenetwork/core";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { describe, expect, test } from "vitest";
import { NetworkService } from "../service/service.ts";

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

  function makeFallbackHarness(rows: Record<string, unknown>[], appId: "love" | "friendship" = "love") {
    const clock = new SimClock(NOW);
    const queries: string[] = [];
    const scoreCalls: Array<{ memberId: string; memberAge: number; domain: string; kind: string }> = [];
    let ticketCalls = 0;

    const fakeTx = (async (strings: TemplateStringsArray) => {
      const q = strings.join(" ").toLowerCase();
      queries.push(q);
      if (q.includes("from network.members m") && q.includes("platform.matching_ages")) {
        return rows;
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
        fetchRecommendations: async () => undefined,
      },
      emitSupplyGap: async () => {},
    };

    return {
      queries,
      scoreCalls,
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
});
