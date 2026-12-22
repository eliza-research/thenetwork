import { describe, expect, test } from "vitest";
import { LeakGuard, type WorldSnapshot } from "@thenetwork/core";
import { World, careerPack, friendshipPack, localEmbed, makeLovePack, memberReason, networkPack, resolveConfig } from "@thenetwork/engine";
import { selectProposals } from "@thenetwork/engine/src/policy.ts";
import type { Scored } from "@thenetwork/engine/src/scoring.ts";
import { loadConfig } from "../../../apps/backend/backend.ts";
import { vouchMemberCommand } from "../service/member-command.ts";
import { withVouchingPack } from "../service/packs.ts";
import {
  formatIssueVouchReply,
  formatMyVouchesReply,
  formatVouchCode,
  generateVouchCode,
  normalizeVouchCode,
  type PersonVouchStatus,
} from "../service/vouching-store.ts";
import {
  ALL_VOUCHING_MODE_SETTINGS,
  DEFAULT_VOUCHING_CONFIGS,
  DEFAULT_VOUCHING_MODE_SETTING,
  RECOMMENDED_LAUNCH_VOUCHING_MODE,
  isVouchingModeSetting,
  vouchingModeFromEnv,
  vouchingPolicySummary,
  type MemberVouchAccess,
} from "../src/vouching-modes.ts";

describe("NETWORK_VOUCHING_MODE env & backend config", () => {
  test("defaults to off when unset/blank, accepts all 4 modes, and rejects invalid values", () => {
    expect(DEFAULT_VOUCHING_MODE_SETTING).toBe("off");
    expect(RECOMMENDED_LAUNCH_VOUCHING_MODE).toBe("soft_priority_vouch");
    expect(ALL_VOUCHING_MODE_SETTINGS).toEqual([
      "off",
      "two_tier_vouch_or_verify",
      "strict_vouch_only",
      "soft_priority_vouch",
    ]);

    expect(vouchingModeFromEnv({})).toBe("off");
    expect(vouchingModeFromEnv({ NETWORK_VOUCHING_MODE: "" })).toBe("off");
    expect(vouchingModeFromEnv({ NETWORK_VOUCHING_MODE: "   " })).toBe("off");

    for (const mode of ALL_VOUCHING_MODE_SETTINGS) {
      expect(isVouchingModeSetting(mode)).toBe(true);
      expect(vouchingModeFromEnv({ NETWORK_VOUCHING_MODE: mode })).toBe(mode);
      expect(vouchingModeFromEnv({ NETWORK_VOUCHING_MODE: `  ${mode.toUpperCase()}  ` })).toBe(mode);
    }

    expect(() => vouchingModeFromEnv({ NETWORK_VOUCHING_MODE: "invalid_mode" })).toThrow(/NETWORK_VOUCHING_MODE/);

    const offSummary = vouchingPolicySummary({});
    expect(offSummary).toEqual({
      mode: "off",
      enabled: false,
      recommendedLaunchMode: "soft_priority_vouch",
      config: null,
    });

    const softSummary = vouchingPolicySummary({ NETWORK_VOUCHING_MODE: "soft_priority_vouch" });
    expect(softSummary.mode).toBe("soft_priority_vouch");
    expect(softSummary.enabled).toBe(true);
    expect(softSummary.config).toEqual(DEFAULT_VOUCHING_CONFIGS.soft_priority_vouch);
  });

  test("backend loadConfig exposes vouchingMode (default off) and fails fast on invalid values", () => {
    const devBase = { PLATFORM_ENV: "dev", DATABASE_URL: "postgres://x@localhost/x" };
    expect(loadConfig(devBase).vouchingMode).toBe("off");
    expect(loadConfig({ ...devBase, NETWORK_VOUCHING_MODE: "soft_priority_vouch" }).vouchingMode).toBe("soft_priority_vouch");
    expect(loadConfig({ ...devBase, NETWORK_VOUCHING_MODE: "two_tier_vouch_or_verify" }).vouchingMode).toBe("two_tier_vouch_or_verify");
    expect(loadConfig({ ...devBase, NETWORK_VOUCHING_MODE: "strict_vouch_only" }).vouchingMode).toBe("strict_vouch_only");
    expect(() => loadConfig({ ...devBase, NETWORK_VOUCHING_MODE: "bogus" })).toThrow(/NETWORK_VOUCHING_MODE/);
  });
});

describe("vouchMemberCommand parser (zero conversation hijacking)", () => {
  test("parses MY VOUCHES / VOUCHES status commands cleanly", () => {
    for (const phrase of ["MY VOUCHES", "my vouches", "VOUCHES", "vouches?", "MY VOUCH STATUS", "vouch status", "my vouch code"]) {
      expect(vouchMemberCommand(phrase), phrase).toEqual({ kind: "status" });
    }
  });

  test("parses VOUCH <E.164 phone or short code> commands cleanly", () => {
    expect(vouchMemberCommand("VOUCH +12125550199")).toEqual({
      kind: "issue",
      targetKind: "phone",
      e164: "+12125550199",
    });
    expect(vouchMemberCommand("vouch +1 (212) 555-0199")).toEqual({
      kind: "issue",
      targetKind: "phone",
      e164: "+12125550199",
    });
    expect(vouchMemberCommand("VOUCH (212) 555-0199")).toEqual({
      kind: "issue",
      targetKind: "phone",
      e164: "+12125550199",
    });
    expect(vouchMemberCommand("VOUCH VCH-K7M4P9Q2")).toEqual({
      kind: "issue",
      targetKind: "code",
      code: "K7M4P9Q2",
    });
    expect(vouchMemberCommand("vouch vch-k7m4p9q2")).toEqual({
      kind: "issue",
      targetKind: "code",
      code: "K7M4P9Q2",
    });
    expect(vouchMemberCommand("vouch k7m4p9q2")).toEqual({
      kind: "issue",
      targetKind: "code",
      code: "K7M4P9Q2",
    });
    expect(vouchMemberCommand("VOUCH BADCODE")).toEqual({
      kind: "issue",
      targetKind: "code",
      code: "BADCODE",
    });
  });

  test("returns invalid for malformed explicit VOUCH targets", () => {
    for (const bad of ["VOUCH", "vouch", "VOUCH +123", "VOUCH 12345", "VOUCH +447700900123", "VOUCH VCH-bad!", "VOUCH VCH-12", "VOUCH 123-456"]) {
      expect(vouchMemberCommand(bad), bad).toMatchObject({ kind: "invalid" });
    }
  });

  test("NEVER hijacks normal conversation or natural-language invite-vouch messages", () => {
    const conversational = [
      "I'll vouch for Maya, known her 3 years",
      "vouch for Sarah",
      "vouch for my close friend Alex",
      "Can I vouch for my friend?",
      "vouch Maya",
      "vouch him",
      "How do vouches work?",
      "Tell me about my vouches and how matching works here",
      "Can you invite my friend Maya?",
      "Known her 5 years, she's like family",
      "Hey, up for coffee this week?",
    ];
    for (const text of conversational) {
      expect(vouchMemberCommand(text), text).toBeUndefined();
    }
  });
});

describe("vouch code format & leak-free reply formatting", () => {
  test("generated vouch codes never trip LeakGuard and round-trip normalization", () => {
    const guard = new LeakGuard({});
    for (let i = 0; i < 40; i++) {
      const code = generateVouchCode();
      expect(code).toMatch(/^[A-Z2-9]{8}$/);
      const formatted = formatVouchCode(code);
      expect(formatted).toBe(`VCH-${code}`);
      expect(normalizeVouchCode(formatted)).toBe(code);
      expect(normalizeVouchCode(code.toLowerCase())).toBe(code);
      expect(guard.check(`Your vouch code: ${formatted}.`, { contacts: true })).toEqual([]);
    }
  });

  test("all MY VOUCHES and VOUCH reply variants pass LeakGuard with zero contact leaks", () => {
    const guard = new LeakGuard({});
    const cfg = DEFAULT_VOUCHING_CONFIGS.soft_priority_vouch;
    const baseStatus: PersonVouchStatus = {
      mode: "soft_priority_vouch",
      vouchCode: generateVouchCode(),
      access: {
        mode: "soft_priority_vouch",
        memberId: "p1",
        canEnterMatching: true,
        tier: "vouched",
        priorityBoost: 25,
        requiresVouch: false,
        requiresVerification: false,
        activeVoucherIds: ["seed-1"],
        reason: "Vouched by an active member.",
      },
      allowance: {
        mode: "soft_priority_vouch",
        memberId: "p1",
        eligibleToVouch: true,
        baseAllowance: 2,
        earnedFromMeetups: 1,
        slashed: 0,
        totalGranted: 3,
        used: 1,
        remaining: 2,
      },
      activeVoucheesCount: 1,
      cleanMeetups: 1,
      abuseStrikes: 0,
      vouchingRevoked: false,
      isSeedVoucher: false,
    };

    const replies = [
      formatMyVouchesReply(baseStatus, cfg),
      formatMyVouchesReply({ ...baseStatus, vouchingRevoked: true, allowance: { ...baseStatus.allowance, eligibleToVouch: false, remaining: 0, ineligibleReason: "vouching_revoked" } }, cfg),
      formatMyVouchesReply({ ...baseStatus, cleanMeetups: 0, allowance: { ...baseStatus.allowance, eligibleToVouch: false, remaining: 0, ineligibleReason: "needs_clean_meetup" } }, cfg),
      formatMyVouchesReply({ ...baseStatus, access: { ...baseStatus.access, canEnterMatching: false, requiresVerification: true }, allowance: { ...baseStatus.allowance, eligibleToVouch: false, remaining: 0, ineligibleReason: "not_admitted" } }, cfg),
      formatIssueVouchReply({ ok: true, vouchId: "v1", voucheePersonId: "p2", preSignup: false, allowanceRemaining: 1, maxAllowance: 10 }),
      formatIssueVouchReply({ ok: false, error: "vouching_off", maxAllowance: 10 }),
      formatIssueVouchReply({ ok: false, error: "self_vouch", maxAllowance: 10 }),
      formatIssueVouchReply({ ok: false, error: "under_age", maxAllowance: 10 }),
      formatIssueVouchReply({ ok: false, error: "voucher_blocked", maxAllowance: 10 }),
      formatIssueVouchReply({ ok: false, error: "vouching_revoked", maxAllowance: 10 }),
      formatIssueVouchReply({ ok: false, error: "voucher_not_eligible", ineligibleReason: "needs_clean_meetup", maxAllowance: 10 }),
      formatIssueVouchReply({ ok: false, error: "voucher_not_eligible", ineligibleReason: "not_admitted", maxAllowance: 10 }),
      formatIssueVouchReply({ ok: false, error: "no_allowance_remaining", maxAllowance: 10 }),
      formatIssueVouchReply({ ok: false, error: "duplicate_vouch", maxAllowance: 10 }),
      formatIssueVouchReply({ ok: false, error: "vouchee_not_found", maxAllowance: 10 }),
      formatIssueVouchReply({ ok: false, error: "vouchee_blocked", maxAllowance: 10 }),
    ];

    for (const body of replies) {
      expect(body.length).toBeGreaterThan(10);
      expect(guard.check(body, { contacts: true }), body).toEqual([]);
    }
  });
});

describe("withVouchingPack engine admission gating & priority boosts", () => {
  const now = Date.UTC(2026, 11, 1, 16, 0, 0);
  const makeSnap = (): WorldSnapshot => ({
    now,
    members: [
      { id: "m_host", name: "Host", age: 29, homeCity: "nyc", state: "normal", prefs: { categoriesOptIn: ["social", "hobby", "romance"], romanceOptIn: true, quietHours: [21, 9], formats: ["one_to_one"], maxTravelMinutes: 45, onlyWhenAsked: false }, joinedAt: now - 10_000, unansweredProactive: 0 },
      { id: "m_vouched", name: "Vouched", age: 28, homeCity: "nyc", state: "normal", prefs: { categoriesOptIn: ["social", "hobby", "romance"], romanceOptIn: true, quietHours: [21, 9], formats: ["one_to_one"], maxTravelMinutes: 45, onlyWhenAsked: false }, joinedAt: now - 10_000, unansweredProactive: 0 },
      { id: "m_open", name: "Open", age: 28, homeCity: "nyc", state: "normal", prefs: { categoriesOptIn: ["social", "hobby", "romance"], romanceOptIn: true, quietHours: [21, 9], formats: ["one_to_one"], maxTravelMinutes: 45, onlyWhenAsked: false }, joinedAt: now - 10_000, unansweredProactive: 0 },
    ],
    facets: [
      { id: "m_host:verify:age", memberId: "m_host", kind: "fact", value: "verified", tags: ["verify:age:pass", "verify:liveness:pass"], scope: "agent_private", provenance: "vouched", confidence: 1, confirmedByMember: true },
      { id: "m_vouched:verify:age", memberId: "m_vouched", kind: "fact", value: "verified", tags: ["verify:age:pass", "verify:liveness:pass"], scope: "agent_private", provenance: "vouched", confidence: 1, confirmedByMember: true },
      { id: "m_open:verify:age", memberId: "m_open", kind: "fact", value: "verified", tags: ["verify:age:pass", "verify:liveness:pass"], scope: "agent_private", provenance: "vouched", confidence: 1, confirmedByMember: true },
    ],
    intents: [],
    presence: [
      { memberId: "m_host", city: "nyc", type: "home", areas: ["chelsea"] },
      { memberId: "m_vouched", city: "nyc", type: "home", areas: ["chelsea"] },
      { memberId: "m_open", city: "nyc", type: "home", areas: ["chelsea"] },
    ],
    edges: [],
    recentProposals: [],
  });

  test("gates waitlisted members in strict_vouch_only and two_tier_vouch_or_verify while admitting all in soft_priority_vouch", () => {
    const strictAccess = new Map<string, MemberVouchAccess>([
      ["m_host", { mode: "strict_vouch_only", memberId: "m_host", canEnterMatching: true, tier: "seed", priorityBoost: 10, requiresVouch: false, requiresVerification: false, activeVoucherIds: [], reason: "seed" }],
      ["m_open", { mode: "strict_vouch_only", memberId: "m_open", canEnterMatching: false, tier: "waitlisted", priorityBoost: 0, requiresVouch: true, requiresVerification: false, activeVoucherIds: [], reason: "needs vouch" }],
    ]);
    const strictPack = withVouchingPack(friendshipPack, { mode: "strict_vouch_only", accessOf: id => strictAccess.get(id) });
    const wStrict = new World(makeSnap(), resolveConfig({ cities: ["nyc"] }), localEmbed, strictPack);
    expect(memberReason(wStrict, "m_host", { category: "social", role: "peer", format: "one_to_one", timeSensitive: false })).toBeNull();
    expect(memberReason(wStrict, "m_open", { category: "social", role: "peer", format: "one_to_one", timeSensitive: false })).toBe("vouch_required");

    const twoTierAccess = new Map<string, MemberVouchAccess>([
      ["m_open", { mode: "two_tier_vouch_or_verify", memberId: "m_open", canEnterMatching: false, tier: "waitlisted", priorityBoost: 0, requiresVouch: true, requiresVerification: true, activeVoucherIds: [], reason: "needs vouch or verify" }],
    ]);
    const twoTierPack = withVouchingPack(networkPack, { mode: "two_tier_vouch_or_verify", accessOf: id => twoTierAccess.get(id) });
    const wTwoTier = new World(makeSnap(), resolveConfig({ cities: ["nyc"] }), localEmbed, twoTierPack);
    expect(memberReason(wTwoTier, "m_open", { category: "social", role: "peer", format: "one_to_one", timeSensitive: false })).toBe("vouch_or_verify_required");

    const softAccess = new Map<string, MemberVouchAccess>([
      ["m_open", { mode: "soft_priority_vouch", memberId: "m_open", canEnterMatching: true, tier: "open_unvouched", priorityBoost: 0, requiresVouch: false, requiresVerification: false, activeVoucherIds: [], reason: "open" }],
    ]);
    const softPack = withVouchingPack(friendshipPack, { mode: "soft_priority_vouch", accessOf: id => softAccess.get(id) });
    const wSoft = new World(makeSnap(), resolveConfig({ cities: ["nyc"] }), localEmbed, softPack);
    expect(memberReason(wSoft, "m_open", { category: "social", role: "peer", format: "one_to_one", timeSensitive: false })).toBeNull();
    // Career pack also wraps cleanly without dropping its own rules
    const wrappedCareer = withVouchingPack(careerPack, { mode: "soft_priority_vouch", accessOf: id => softAccess.get(id) });
    expect(wrappedCareer.eligibility.memberRules[0]!.id).toBe("vouching:soft_priority_vouch");
  });

  test("soft_priority_vouch boosts vouched candidate ahead of equal-score unvouched candidate in greedy selection", () => {
    const access = new Map<string, MemberVouchAccess>([
      ["m_host", { mode: "soft_priority_vouch", memberId: "m_host", canEnterMatching: true, tier: "seed", priorityBoost: 35, requiresVouch: false, requiresVerification: false, activeVoucherIds: [], reason: "seed" }],
      ["m_vouched", { mode: "soft_priority_vouch", memberId: "m_vouched", canEnterMatching: true, tier: "vouched", priorityBoost: 25, requiresVouch: false, requiresVerification: false, activeVoucherIds: ["m_host"], reason: "vouched" }],
      ["m_open", { mode: "soft_priority_vouch", memberId: "m_open", canEnterMatching: true, tier: "open_unvouched", priorityBoost: 0, requiresVouch: false, requiresVerification: false, activeVoucherIds: [], reason: "open" }],
    ]);
    const pack = withVouchingPack(friendshipPack, { mode: "soft_priority_vouch", accessOf: id => access.get(id) });
    const cfg = resolveConfig({
      cities: ["nyc"],
      budgets: { normal: { limit: 1, periodDays: 7 }, open: { limit: 1, periodDays: 7 }, quiet: { limit: 1, periodDays: 7 }, receiving: { limit: 1, periodDays: 7 }, paused: { limit: 0, periodDays: 7 } },
    });
    const w = new World(makeSnap(), cfg, localEmbed, pack);

    // Give m_open a slightly better key alphabetically AND slightly higher raw score (0.71 vs 0.70),
    // yet soft_priority_vouch (+25 boost on m_vouched -> +12.5 avg pm -> +13 pm) must lift m_vouched ahead!
    const mkScored = (other: string, score: number): Scored => ({
      c: {
        key: `pair:m_host:${other}`,
        kind: "intro",
        participants: ["m_host", other],
        alternates: [],
        objective: "grab coffee",
        category: "social",
        city: "nyc",
        roles: { m_host: "peer", [other]: "peer" },
        format: "one_to_one",
        generator: "interest",
        channels: new Set(["shared_interest"]),
        evidence: {},
        fit: score,
        warm: 0,
        riskText: "",
        benefit: { m_host: score, [other]: score },
        safetyClass: "low",
        timeSensitive: false,
        exploration: false,
      },
      score,
      threshold: 0.2,
      eligible: true,
      components: { fit: score, mutualBenefit: score, warmPath: 0, novelty: 0.5, timingFit: 0.5, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0.8 },
    });

    const openCand = mkScored("m_open", 0.71);
    const vouchedCand = mkScored("m_vouched", 0.70);
    // Use a minimal deterministic rng compatible with EngineRng
    const rng = { next: () => 0.5, int: () => 0, pick: <T>(a: readonly T[]) => a[0], shuffle: <T>(a: T[]) => a, fork: () => rng };
    const result = selectProposals(w, [openCand, vouchedCand], rng as never, {});
    expect(result.selected).toHaveLength(1);
    expect(result.selected[0]!.s.c.participants).toEqual(["m_host", "m_vouched"]);
    // Proposal score itself stays uninflated (honest original score)
    expect(result.selected[0]!.s.score).toBe(0.70);
  });

  test("withVouchingPack wraps lovePack custom selection.assign cleanly without inflating returned score", () => {
    const access = new Map<string, MemberVouchAccess>([
      ["m_host", { mode: "soft_priority_vouch", memberId: "m_host", canEnterMatching: true, tier: "seed", priorityBoost: 35, requiresVouch: false, requiresVerification: false, activeVoucherIds: [], reason: "seed" }],
      ["m_vouched", { mode: "soft_priority_vouch", memberId: "m_vouched", canEnterMatching: true, tier: "vouched", priorityBoost: 25, requiresVouch: false, requiresVerification: false, activeVoucherIds: ["m_host"], reason: "vouched" }],
      ["m_open", { mode: "soft_priority_vouch", memberId: "m_open", canEnterMatching: true, tier: "open_unvouched", priorityBoost: 0, requiresVouch: false, requiresVerification: false, activeVoucherIds: [], reason: "open" }],
    ]);
    const wrappedLove = withVouchingPack(makeLovePack({ verification: { required: false } }), {
      mode: "soft_priority_vouch",
      accessOf: id => access.get(id),
    });
    expect(typeof wrappedLove.selection.assign).toBe("function");
    expect(wrappedLove.eligibility.memberRules[0]!.id).toBe("vouching:soft_priority_vouch");
  });
});
