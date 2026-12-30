import { describe, expect, test } from "vitest";
import type { WorldSnapshot } from "@thenetwork/core";
import { World, careerPack, friendshipPack, localEmbed, memberReason, networkPack, resolveConfig, seatIdOf } from "@thenetwork/engine";
import { withVouchingPack } from "../service/packs.ts";
import type { MemberVouchAccess } from "../src/vouching-modes.ts";

const now = Date.UTC(2026, 11, 20, 12, 0, 0);
const ORPHAN_SEAT_ID = seatIdOf("orphan_posting");

const makeSnap = (): WorldSnapshot => ({
  now,
  members: [
    {
      id: "m_known",
      name: "Known",
      age: 30,
      homeCity: "nyc",
      state: "normal",
      prefs: { categoriesOptIn: ["social"], romanceOptIn: false, quietHours: [21, 9], formats: ["one_to_one"], maxTravelMinutes: 45, onlyWhenAsked: false },
      joinedAt: now - 10_000,
      unansweredProactive: 0,
    },
    {
      id: "m_missing",
      name: "Missing",
      age: 29,
      homeCity: "nyc",
      state: "normal",
      prefs: { categoriesOptIn: ["social"], romanceOptIn: false, quietHours: [21, 9], formats: ["one_to_one"], maxTravelMinutes: 45, onlyWhenAsked: false },
      joinedAt: now - 10_000,
      unansweredProactive: 0,
    },
    {
      id: ORPHAN_SEAT_ID,
      name: "Orphan Role Seat",
      age: 30,
      homeCity: "nyc",
      state: "normal",
      prefs: { categoriesOptIn: ["professional"], romanceOptIn: false, quietHours: [21, 9], formats: ["one_to_one"], maxTravelMinutes: 45, onlyWhenAsked: false },
      joinedAt: now - 10_000,
      unansweredProactive: 0,
    },
  ],
  facets: ["m_known", "m_missing", ORPHAN_SEAT_ID].map(id => ({
    id: `${id}:verified`,
    memberId: id,
    kind: "fact" as const,
    value: "Verified",
    tags: ["verify:age:pass", "verify:liveness:pass"],
    scope: "agent_private" as const,
    provenance: "vouched" as const,
    confidence: 1,
    confirmedByMember: true,
    status: "confirmed" as const,
    validFrom: now - 10_000,
  })),
  intents: [],
  presence: [
    { memberId: "m_known", city: "nyc", type: "home", areas: ["chelsea"] },
    { memberId: "m_missing", city: "nyc", type: "home", areas: ["chelsea"] },
    { memberId: ORPHAN_SEAT_ID, city: "nyc", type: "home", areas: ["chelsea"] },
  ],
  edges: [],
  recentProposals: [],
});

describe("withVouchingPack fail-closed access checks", () => {
  const ctx = { category: "social", role: "peer", format: "one_to_one", timeSensitive: false } as const;

  test("fails closed when accessOf returns undefined in strict_vouch_only and two_tier_vouch_or_verify", () => {
    const knownAccess = new Map<string, MemberVouchAccess>([
      ["m_known", { mode: "strict_vouch_only", memberId: "m_known", canEnterMatching: true, tier: "seed", priorityBoost: 10, requiresVouch: false, requiresVerification: false, activeVoucherIds: [], reason: "seed" }],
    ]);

    const strictPack = withVouchingPack(friendshipPack, { mode: "strict_vouch_only", accessOf: id => knownAccess.get(id) });
    const wStrict = new World(makeSnap(), resolveConfig({ cities: ["nyc"] }), localEmbed, strictPack);
    expect(memberReason(wStrict, "m_known", ctx)).toBeNull();
    expect(memberReason(wStrict, "m_missing", ctx)).toBe("vouch_required");

    const twoTierPack = withVouchingPack(networkPack, { mode: "two_tier_vouch_or_verify", accessOf: id => knownAccess.get(id) });
    const wTwoTier = new World(makeSnap(), resolveConfig({ cities: ["nyc"] }), localEmbed, twoTierPack);
    expect(memberReason(wTwoTier, "m_known", ctx)).toBeNull();
    expect(memberReason(wTwoTier, "m_missing", ctx)).toBe("vouch_or_verify_required");
  });

  test("fails closed for career seats without a resolvable seat owner even if accessOf had an entry for the seat id", () => {
    const seatIdSpoof = new Map<string, MemberVouchAccess>([
      [ORPHAN_SEAT_ID, { mode: "soft_priority_vouch", memberId: ORPHAN_SEAT_ID, canEnterMatching: true, tier: "seed", priorityBoost: 35, requiresVouch: false, requiresVerification: false, activeVoucherIds: [], reason: "spoof" }],
    ]);
    const wrappedCareer = withVouchingPack(careerPack, { mode: "soft_priority_vouch", accessOf: id => seatIdSpoof.get(id) });
    const wCareer = new World(makeSnap(), resolveConfig({ cities: ["nyc"] }), localEmbed, wrappedCareer);
    expect(memberReason(wCareer, ORPHAN_SEAT_ID, { category: "professional", role: "peer", format: "one_to_one", timeSensitive: false })).toBe("safety_hold");
  });
});
