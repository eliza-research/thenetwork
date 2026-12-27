import { describe, expect, test } from "vitest";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import type { QueueRow } from "@thenetwork/blooio";
import { LOVE_DEFAULT_OPTIONS, loveHardPairCurrent } from "@thenetwork/engine/src/packs/love/index.ts";
import { NetworkRuntime } from "../service/runtime.ts";

const NOW = Date.UTC(2026, 11, 26, 16, 0, 0);
const BODY = "Ready for an intro?";

type SqlFragment = { __sql: string; values: unknown[] };
const isSqlFragment = (v: unknown): v is SqlFragment =>
  typeof v === "object" && v !== null && "__sql" in v;

function makeMemberRow(id: string, name: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name,
    home_city: "nyc",
    prefs: { romanceOptIn: true, categoriesOptIn: ["romance"], formats: ["one_to_one"], onlyWhenAsked: false },
    participation_state: "normal",
    participation_window: null,
    joined_at: new Date(NOW - 30 * 86_400_000),
    unanswered_proactive: 0,
    age: 28,
    matching_age: 28,
    age_missing: false,
    ab_birth_date: null,
    ab_birth_lower: null,
    ab_birth_upper: null,
    ab_birth_youngest: null,
    ab_floor_birth_lower: null,
    ab_floor_birth_upper: null,
    ab_floor_birth_youngest: null,
    ab_signup_minor_cap: null,
    ...overrides,
  };
}

function makeFacetRow(memberId: string, tags: string[]) {
  return {
    app_id: "love",
    id: `${memberId}:profile`,
    member_id: memberId,
    kind: "fact",
    value: "profile",
    tags,
    privacy_scope: "matchable",
    provenance: "said",
    source: "onboarding",
    confidence: 1,
    status: "confirmed",
    valid_from: new Date(NOW - 30 * 86_400_000),
    valid_to: null,
    observed_at: new Date(NOW - 10 * 86_400_000),
  };
}

function makeFixture(
  members: Record<string, unknown>[],
  opts: { anaAgeRange?: string; benAgeRange?: string } = {},
) {
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const state = {
    members: [
      { id: "ana", age: 28, optedOut: false, held: false, minor: false, minorSignal: false, ageConflict: false, ageUnknown: false },
      { id: "ben", age: 28, optedOut: false, held: false, minor: false, minorSignal: false, ageConflict: false, ageUnknown: false },
    ],
    declinedIds: [] as string[],
    trust: [] as Array<{ id: string; level: string }>,
    reports: [] as unknown[],
    blocks: [] as string[],
    avoid: [] as string[],
    asks: [] as unknown[],
    feedback: [] as unknown[],
    interactions: [] as unknown[],
    opps: [
      {
        id: "opp-1",
        category: "romance",
        stage: "probing",
        participants: ["ana", "ben"],
        contacted: ["ana"],
        status: [["ana", "probing"], ["ben", "pending"]],
        review: { decision: "approve", source: "staff", reviewer: "staff-1", at: NOW - 1000 },
      },
    ],
  };
  const facets = [
    makeFacetRow("ana", [
      "romance:is:woman",
      "romance:seeks:man",
      `romance:age:${opts.anaAgeRange ?? "25-35"}`,
      "love:scope:radius:10",
      "love:max_miles:10",
      "love:zip:10003",
      "love:goal:long_term",
      "love:politics:moderate",
      "verify:age:pass",
      "verify:liveness:pass",
    ]),
    makeFacetRow("ben", [
      "romance:is:man",
      "romance:seeks:woman",
      `romance:age:${opts.benAgeRange ?? "25-35"}`,
      "love:scope:radius:10",
      "love:max_miles:10",
      "love:zip:10003",
      "love:goal:long_term",
      "love:politics:moderate",
      "verify:age:pass",
      "verify:liveness:pass",
    ]),
  ];

  const txFn = (first: TemplateStringsArray | unknown[], ...values: unknown[]) => {
    if (!Array.isArray(first) || !("raw" in first)) {
      return { __sql: `(${(first as unknown[]).map(() => "?").join(",")})`, values: [...(first as unknown[])] };
    }
    const strings = first as TemplateStringsArray;
    let sql = strings[0] ?? "";
    const flatValues: unknown[] = [];
    for (let i = 0; i < values.length; i++) {
      const value = values[i];
      if (isSqlFragment(value)) {
        sql += value.__sql;
        flatValues.push(...value.values);
      } else {
        sql += "?";
        flatValues.push(value);
      }
      sql += strings[i + 1] ?? "";
    }
    const normalized = sql.replace(/\s+/g, " ").trim();
    if (normalized.startsWith("select ") || normalized.startsWith("select\n")) {
      queries.push({ sql: normalized, values: flatValues });
      if (normalized.includes("from network.messages msg")) {
        return Promise.resolve([{ type: "probe", body: BODY }]);
      }
      if (normalized.includes("from network.network_state")) {
        return Promise.resolve([{ state }]);
      }
      if (normalized.includes("from network.members m join platform.matching_ages a")) {
        return Promise.resolve(members);
      }
      if (normalized.includes("from network.facets")) {
        return Promise.resolve(facets);
      }
      if (normalized.includes("from network.presence") || normalized.includes("from network.edges") || normalized.includes("set_config")) {
        return Promise.resolve([]);
      }
    }
    return { __sql: normalized, values: flatValues };
  };

  const fakeRt = {
    app: { id: "love" },
    pg: { id: "love:nyc" },
    clock: { now: () => NOW },
    wiring: {
      hooks: {
        hardLovePairCurrent: (input: Parameters<typeof loveHardPairCurrent>[0], participants: Parameters<typeof loveHardPairCurrent>[1]) =>
          loveHardPairCurrent(input, participants, "nyc", LOVE_DEFAULT_OPTIONS),
      },
    },
    loveContact: (NetworkRuntime.prototype as unknown as { loveContact: unknown }).loveContact,
    canonicalPairBlocked: async () => false,
    relayParties: async () =>
      new Map([
        ["ana", { adult: true, held: false, optedOut: false, teenReady: false, birthKey: 0 }],
        ["ben", { adult: true, held: false, optedOut: false, teenReady: false, birthKey: 0 }],
      ]),
  };

  const row = {
    id: "msg-1",
    app: "love",
    kind: "proactive",
    memberId: "ana",
    oppId: "opp-1",
    to: "+15555550101",
    text: BODY,
    mediaUrls: [],
  } as unknown as QueueRow;

  const call = () => NetworkRuntime.prototype.lovePairAdmission.call(fakeRt, txFn as unknown as SQL, row);
  return { call, queries };
}

describe("lovePairAdmission canonical effective age", () => {
  test("refuses when canonical person birth readings fall outside the partner age range even if matching_age is stale", async () => {
    const f = makeFixture([
      makeMemberRow("ana", "Ana"),
      makeMemberRow("ben", "Ben", {
        age: 28,
        matching_age: 28,
        ab_birth_date: 20060515,
        ab_birth_lower: 20060515,
        ab_birth_upper: 20060515,
        ab_birth_youngest: 20060515,
      }),
    ]);
    expect(await f.call()).toEqual({ ok: false, reason: "love_pair_changed" });
  });

  test("refuses when canonical floor birth readings lower effective age outside the partner age range", async () => {
    const f = makeFixture([
      makeMemberRow("ana", "Ana"),
      makeMemberRow("ben", "Ben", {
        age: 28,
        matching_age: 28,
        ab_floor_birth_lower: 20060515,
        ab_floor_birth_upper: 20060515,
        ab_floor_birth_youngest: 20060515,
      }),
    ]);
    expect(await f.call()).toEqual({ ok: false, reason: "love_pair_changed" });
  });

  test("refuses when age_missing is true even if matching_age is non-null", async () => {
    const f = makeFixture([
      makeMemberRow("ana", "Ana"),
      makeMemberRow("ben", "Ben", {
        age: 28,
        matching_age: 28,
        age_missing: true,
      }),
    ]);
    expect(await f.call()).toEqual({ ok: false, reason: "love_pair_changed" });
  });

  test("refuses when signup_minor_cap lowers effective age below adult matching threshold", async () => {
    const f = makeFixture([
      makeMemberRow("ana", "Ana"),
      makeMemberRow("ben", "Ben", {
        age: 28,
        matching_age: 28,
        ab_signup_minor_cap: 16,
      }),
    ]);
    expect(await f.call()).toEqual({ ok: false, reason: "love_pair_changed" });
  });

  test("refuses when signup_minor_cap lowers an adult birth reading below adult matching threshold", async () => {
    const f = makeFixture([
      makeMemberRow("ana", "Ana"),
      makeMemberRow("ben", "Ben", {
        age: 28,
        matching_age: 28,
        ab_birth_date: 19980515,
        ab_birth_lower: 19980515,
        ab_birth_upper: 19980515,
        ab_birth_youngest: 19980515,
        ab_signup_minor_cap: 16,
      }),
    ]);
    expect(await f.call()).toEqual({ ok: false, reason: "love_pair_changed" });
  });

  test("allows an adult pair whose canonical birth readings match the partner age range", async () => {
    const f = makeFixture([
      makeMemberRow("ana", "Ana", {
        ab_birth_date: 19980515,
        ab_birth_lower: 19980515,
        ab_birth_upper: 19980515,
        ab_birth_youngest: 19980515,
      }),
      makeMemberRow("ben", "Ben", {
        ab_birth_date: 19980515,
        ab_birth_lower: 19980515,
        ab_birth_upper: 19980515,
        ab_birth_youngest: 19980515,
      }),
    ]);
    expect(await f.call()).toEqual({ ok: true });
    const ageAsOf = f.queries.find(q => q.sql.includes("set_config('app.age_as_of'"));
    expect(ageAsOf?.values).toEqual([new Date(NOW).toISOString()]);
    const membersSql = f.queries.find(q => q.sql.includes("from network.members m join platform.matching_ages a"))?.sql ?? "";
    expect(membersSql).toContain("a.age as matching_age");
    expect(membersSql).toContain("not coalesce(a.signup_age_observed, false)");
    expect(membersSql).toContain("left join platform.people p on p.id=m.person_id");
    expect(membersSql).toContain("a.birth_date as ab_birth_date");
    expect(membersSql).toContain("a.signup_minor_cap as ab_signup_minor_cap");
  });

  test("allows a signup-observed adult when age_missing is false and matching_age is within range", async () => {
    const f = makeFixture(
      [
        makeMemberRow("ana", "Ana"),
        makeMemberRow("ben", "Ben", {
          age: 18,
          matching_age: 18,
          age_missing: false,
          ab_signup_minor_cap: 18,
        }),
      ],
      { anaAgeRange: "18-30" },
    );
    expect(await f.call()).toEqual({ ok: true });
  });
});
