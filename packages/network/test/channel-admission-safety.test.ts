import { DAY, HOUR, SimClock } from "@thenetwork/core";
import { engineQuestionDeliveryPrefix } from "@thenetwork/core/rules/engineAsks";
import { reengagementDeliveryPrefix } from "@thenetwork/core/rules/outreachPolicy";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../service/channel.ts";
import { interruptionFeedbackKey } from "../src/interruption-feedback.ts";
import { weeklyCheckinDeliveryPrefix } from "../src/network.ts";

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

const NOW = Date.UTC(2026, 11, 15, 16, 0, 0);
const MEMBER_ID = "friendship_m1";
const OPP_ID = "opp_1";

function adultAuthority() {
  return {
    age: 30,
    matching_age: 30,
    age_missing: false,
    minor_signal_at: null as Date | null,
    banned: false,
    staff_held: false,
    report_held: false,
    ...birthColumnsForAge(30, NOW),
  };
}

function makeAdmit(appId: "friendship" | "love" | "ntwrk" = "friendship") {
  const clock = new SimClock(NOW);
  const adapter = new BlooioAdapter({
    provider: { send: async () => ({ providerMessageId: "p1" }) } as never,
    clock,
    from: "+12125550100",
    app: appId,
    city: "nyc",
  });
  const fakeRt = {
    app: { id: appId },
    city: "nyc",
    pg: { id: `${appId}:nyc` },
    sql: {} as SQL,
    net: { opps: new Map() },
    memberOf: () => undefined,
    stateCurrent: async () => true,
    view: { isCurrent: async () => true },
  };
  adapter.attach(fakeRt as never);
  const admit = (adapter.queue as unknown as {
    o: { checks: { admit: (row: Record<string, unknown>, tx: SQL) => Promise<{ ok: boolean; reason?: string }> } };
  }).o.checks.admit;
  return async (row: Record<string, unknown>, handler: (q: string) => unknown[]) => {
    const queries: string[] = [];
    const fakeTx = ((strings: TemplateStringsArray) => {
      const q = strings.join(" ").toLowerCase();
      queries.push(q);
      return Promise.resolve(handler(q));
    }) as unknown as SQL;
    const res = await admit(row, fakeTx);
    return { res, queries };
  };
}

function unsafeVariants(): Array<{ name: string; patch: Record<string, unknown> }> {
  return [
    { name: "banned", patch: { banned: true } },
    { name: "staff_held", patch: { staff_held: true } },
    { name: "report_held", patch: { report_held: true } },
    { name: "open minor_signal_at", patch: { minor_signal_at: new Date(NOW - HOUR) } },
    { name: "signup_minor_cap 16", patch: { ab_signup_minor_cap: 16 } },
    { name: "age_missing true", patch: { age_missing: true } },
    { name: "minor birth readings", patch: birthColumnsForAge(16, NOW) },
    {
      name: "birth reading conflict",
      patch: {
        ...birthColumnsForAge(30, NOW),
        ab_floor_birth_lower: birthColumnsForAge(30, NOW).ab_birth_upper + 100,
        ab_floor_birth_upper: birthColumnsForAge(30, NOW).ab_birth_upper + 200,
        ab_floor_birth_youngest: birthColumnsForAge(30, NOW).ab_birth_upper + 150,
      },
    },
  ];
}

describe("channel admission enforces canonical age and safety authority", () => {
  test("interruptionSurveyAdmission refuses unsafe/unverified authority and allows clean adult", async () => {
    const call = makeAdmit("friendship");
    const row = {
      id: interruptionFeedbackKey("friendship", MEMBER_ID, OPP_ID),
      app: "friendship",
      memberId: MEMBER_ID,
      kind: "proactive",
      text: "Was that worth your time?",
    };
    const state = {
      declinedIds: [],
      opps: [{ id: OPP_ID }],
      trust: [],
      reports: [],
      members: [{
        id: MEMBER_ID,
        name: "Ari",
        age: 30,
        stage: "active",
        state: "active",
        optedOut: false,
        onlyWhenAsked: false,
        interruptionSurvey: { opportunityId: OPP_ID, sentAt: NOW - HOUR },
      }],
    };
    const baseRow = {
      ...adultAuthority(),
      participation_state: "normal",
      participation_window: null,
      opted_out: false,
    };

    for (const v of unsafeVariants()) {
      const { res } = await call(row, q => {
        if (q.includes("from network.network_state")) return [{ state }];
        if (q.includes("from network.members")) return [{ ...baseRow, ...v.patch }];
        return [];
      });
      expect(res, v.name).toEqual({ ok: false, reason: "interruption_survey_changed" });
    }

    const ok = await call(row, q => {
      if (q.includes("from network.network_state")) return [{ state }];
      if (q.includes("from network.members")) return [baseRow];
      return [];
    });
    expect(ok.res).toEqual({ ok: true });
    expect(ok.queries.some(q => q.includes("set_config") && q.includes("app.age_as_of"))).toBe(true);
    expect(ok.queries.some(q => q.includes("age_missing"))).toBe(true);

    const cleared = {
      ...state,
      members: [{ ...state.members[0], minorClearedAt: NOW - 30 * 60_000 }],
    };
    const clearedRes = await call(row, q => {
      if (q.includes("from network.network_state")) return [{ state: cleared }];
      if (q.includes("from network.members")) return [{ ...baseRow, minor_signal_at: new Date(NOW - 2 * HOUR) }];
      return [];
    });
    expect(clearedRes.res).toEqual({ ok: true });
  });

  test("reengagementAdmission refuses unsafe/unverified authority and allows clean adult", async () => {
    const call = makeAdmit("friendship");
    const stagedAt = NOW - HOUR;
    const row = {
      id: `${reengagementDeliveryPrefix}${MEMBER_ID}:1`,
      app: "friendship",
      memberId: MEMBER_ID,
      kind: "proactive",
      text: "Still up for meeting people?",
    };
    const baseRow = {
      ...adultAuthority(),
      ts: new Date(stagedAt),
      participation_state: "normal",
      participation_window: null,
      opted_out: false,
      onlyWhenAsked: true,
      reengaged: true,
      lastInbound: NOW - 60 * DAY,
      lastAskAt: stagedAt,
      heldHighAt: NOW - HOUR,
      minor: false,
      minorSignal: false,
      minorReported: false,
      ageConflict: false,
      ageUnknown: false,
      minorClearedAt: null,
    };

    for (const v of unsafeVariants()) {
      const { res } = await call(row, q => (q.includes("from network.messages") ? [{ ...baseRow, ...v.patch }] : []));
      expect(res, v.name).toEqual({ ok: false, reason: "reengagement_changed" });
    }

    const ok = await call(row, q => (q.includes("from network.messages") ? [baseRow] : []));
    expect(ok.res).toEqual({ ok: true });
    expect(ok.queries.some(q => q.includes("set_config") && q.includes("app.age_as_of"))).toBe(true);
    expect(ok.queries.some(q => q.includes("age_missing"))).toBe(true);
  });

  test("weeklyCheckinAdmission refuses unsafe/unverified authority and allows clean adult", async () => {
    const call = makeAdmit("friendship");
    const row = {
      id: `${weeklyCheckinDeliveryPrefix}${MEMBER_ID}:1`,
      app: "friendship",
      memberId: MEMBER_ID,
      kind: "proactive",
      text: "Any plans this week?",
    };
    const baseRow = {
      ...adultAuthority(),
      participation_state: "normal",
      participation_window: null,
      opted_out: false,
      weekly: true,
      minor: false,
      minorSignal: false,
      minorReported: false,
      ageConflict: false,
      ageUnknown: false,
      minorClearedAt: null,
      onlyWhenAsked: false,
    };

    for (const v of unsafeVariants()) {
      const { res } = await call(row, q => (q.includes("from network.messages") ? [{ ...baseRow, ...v.patch }] : []));
      expect(res, v.name).toEqual({ ok: false, reason: "weekly_checkin_changed" });
    }

    const ok = await call(row, q => (q.includes("from network.messages") ? [baseRow] : []));
    expect(ok.res).toEqual({ ok: true });
    expect(ok.queries.some(q => q.includes("set_config") && q.includes("app.age_as_of"))).toBe(true);
    expect(ok.queries.some(q => q.includes("age_missing"))).toBe(true);
  });

  test("engineQuestionAdmission refuses unsafe/unverified authority on transactional sends and allows clean adult", async () => {
    const call = makeAdmit("friendship");
    const row = {
      id: `${engineQuestionDeliveryPrefix}${MEMBER_ID}:1`,
      app: "friendship",
      memberId: MEMBER_ID,
      kind: "transactional",
      text: "What neighborhoods work best for you?",
    };
    const baseRow = {
      ...adultAuthority(),
      awaited_id: row.id,
      asked_at: NOW - 5 * 60_000,
      only_when_asked: false,
      minor: false,
      minorSignal: false,
      minorReported: false,
      ageConflict: false,
      ageUnknown: false,
      minorClearedAt: null,
      participation_state: "normal",
      participation_window: null,
      opted_out: false,
    };

    for (const v of unsafeVariants()) {
      const { res } = await call(row, q => {
        if (!q.includes("from network.messages")) return [];
        const merged = { ...baseRow, ...v.patch };
        return [{ ...merged, held: merged.banned || merged.staff_held || merged.report_held, restricted_age: merged.minor || merged.ageConflict }];
      });
      expect(res, v.name).toEqual({ ok: false, reason: "engine_question_changed" });
    }

    const ok = await call(row, q => (q.includes("from network.messages") ? [baseRow] : []));
    expect(ok.res).toEqual({ ok: true });
    expect(ok.queries.some(q => q.includes("set_config") && q.includes("app.age_as_of"))).toBe(true);
    expect(ok.queries.some(q => q.includes("age_missing"))).toBe(true);
  });
});
