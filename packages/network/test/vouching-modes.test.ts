import { describe, expect, test } from "vitest";
import {
  ALL_VOUCHING_MODES,
  DEFAULT_VOUCHING_CONFIGS,
  VouchingPrototypeStore,
  computeVouchAllowance,
  isVouchingMode,
} from "../src/vouching-modes.ts";

describe("parallel vouching prototypes (all 3 modes side-by-side)", () => {
  test("exports all 3 modes cleanly and validates mode toggle values", () => {
    expect(ALL_VOUCHING_MODES).toEqual([
      "two_tier_vouch_or_verify",
      "strict_vouch_only",
      "soft_priority_vouch",
    ]);
    for (const mode of ALL_VOUCHING_MODES) {
      expect(isVouchingMode(mode)).toBe(true);
      expect(DEFAULT_VOUCHING_CONFIGS[mode].earnedPerCleanMeetup).toBe(1);
    }
    expect(isVouchingMode("unknown_mode")).toBe(false);
  });

  test("compares seed, vouched, verified-only, and unvouched members side-by-side across all 3 modes", () => {
    const store = new VouchingPrototypeStore({ mode: "two_tier_vouch_or_verify", now: () => 1_700_000_000_000 });
    store.registerMember({ memberId: "seed-1", isSeedVoucher: true, seedAllowance: 5 });
    store.registerMember({ memberId: "vouched-1", verifiedIdentity: false });
    store.registerMember({ memberId: "verified-only-1", verifiedIdentity: true });
    store.registerMember({ memberId: "open-1", verifiedIdentity: false });

    const issued = store.issueVouch({ voucherId: "seed-1", voucheeId: "vouched-1" });
    expect(issued.ok).toBe(true);
    if (issued.ok) expect(issued.allowanceRemaining).toBe(4);

    // Verified-only newcomer:
    // - two_tier_vouch_or_verify: admitted (verified_standard)
    // - strict_vouch_only: waitlisted (requiresVouch)
    // - soft_priority_vouch: admitted (verified_standard, lower boost than vouched)
    const verifiedCmp = store.compareMemberAcrossModes("verified-only-1")!;
    expect(verifiedCmp.two_tier_vouch_or_verify.access).toMatchObject({
      canEnterMatching: true,
      tier: "verified_standard",
    });
    expect(verifiedCmp.strict_vouch_only.access).toMatchObject({
      canEnterMatching: false,
      tier: "waitlisted",
      requiresVouch: true,
    });
    expect(verifiedCmp.soft_priority_vouch.access).toMatchObject({
      canEnterMatching: true,
      tier: "verified_standard",
    });

    // Unvouched + unverified newcomer:
    // - two_tier_vouch_or_verify: waitlisted (needs vouch or verify)
    // - strict_vouch_only: waitlisted (needs vouch)
    // - soft_priority_vouch: admitted (open_unvouched, 0 priority boost)
    const openCmp = store.compareMemberAcrossModes("open-1")!;
    expect(openCmp.two_tier_vouch_or_verify.access).toMatchObject({
      canEnterMatching: false,
      tier: "waitlisted",
      requiresVouch: true,
      requiresVerification: true,
    });
    expect(openCmp.strict_vouch_only.access).toMatchObject({
      canEnterMatching: false,
      tier: "waitlisted",
      requiresVouch: true,
      requiresVerification: false,
    });
    expect(openCmp.soft_priority_vouch.access).toMatchObject({
      canEnterMatching: true,
      tier: "open_unvouched",
      priorityBoost: 0,
    });

    // Cohort summary shows exact side-by-side funnel impact across all 3 modes
    const summary = store.compareCohortAcrossModes();
    expect(summary.two_tier_vouch_or_verify.admittedCount).toBe(3);
    expect(summary.two_tier_vouch_or_verify.waitlistedCount).toBe(1);
    expect(summary.strict_vouch_only.admittedCount).toBe(2);
    expect(summary.strict_vouch_only.waitlistedCount).toBe(2);
    expect(summary.soft_priority_vouch.admittedCount).toBe(4);
    expect(summary.soft_priority_vouch.waitlistedCount).toBe(0);
  });

  test("earns +1 vouch per clean meetup up to cap and unlocks vouching for verified newcomers after 1 clean meetup", () => {
    const store = new VouchingPrototypeStore({ mode: "two_tier_vouch_or_verify" });
    store.registerMember({ memberId: "verified-1", verifiedIdentity: true });
    store.registerMember({ memberId: "friend-1" });
    store.registerMember({ memberId: "friend-2" });
    store.registerMember({ memberId: "friend-3" });

    // Before first clean meetup, verified-only member cannot vouch yet
    expect(store.allowanceOf("verified-1")).toMatchObject({
      eligibleToVouch: false,
      ineligibleReason: "needs_clean_meetup",
      remaining: 0,
    });
    expect(store.issueVouch({ voucherId: "verified-1", voucheeId: "friend-1" })).toEqual({
      ok: false,
      error: "voucher_not_eligible",
    });

    // After 1 clean meetup: base (1) + earned (1) = 2 vouches
    const afterOne = store.recordCleanMeetup("verified-1", 1)!;
    expect(afterOne).toMatchObject({
      eligibleToVouch: true,
      baseAllowance: 1,
      earnedFromMeetups: 1,
      totalGranted: 2,
      remaining: 2,
    });

    expect(store.issueVouch({ voucherId: "verified-1", voucheeId: "friend-1" }).ok).toBe(true);
    expect(store.issueVouch({ voucherId: "verified-1", voucheeId: "friend-2" }).ok).toBe(true);
    expect(store.issueVouch({ voucherId: "verified-1", voucheeId: "friend-3" })).toEqual({
      ok: false,
      error: "no_allowance_remaining",
    });

    // Earning another clean meetup grants +1 more vouch (capped at maxMemberAllowance = 8)
    store.recordCleanMeetup("verified-1", 1);
    expect(store.issueVouch({ voucherId: "verified-1", voucheeId: "friend-3" }).ok).toBe(true);

    store.recordCleanMeetup("verified-1", 20);
    expect(store.allowanceOf("verified-1")!.totalGranted).toBe(
      DEFAULT_VOUCHING_CONFIGS.two_tier_vouch_or_verify.maxMemberAllowance,
    );
  });

  test("rejects self-vouch, duplicate vouch, minors, and banned members", () => {
    const store = new VouchingPrototypeStore({ mode: "strict_vouch_only" });
    store.registerMember({ memberId: "seed-1", isSeedVoucher: true });
    store.registerMember({ memberId: "adult-1" });
    store.registerMember({ memberId: "teen-1", isAdult: false });
    store.registerMember({ memberId: "banned-1", banned: true });

    expect(store.issueVouch({ voucherId: "seed-1", voucheeId: "seed-1" })).toEqual({
      ok: false,
      error: "self_vouch",
    });
    expect(store.issueVouch({ voucherId: "seed-1", voucheeId: "teen-1" })).toEqual({
      ok: false,
      error: "under_age",
    });
    expect(store.issueVouch({ voucherId: "seed-1", voucheeId: "banned-1" })).toEqual({
      ok: false,
      error: "vouchee_blocked",
    });
    expect(store.issueVouch({ voucherId: "seed-1", voucheeId: "adult-1" }).ok).toBe(true);
    expect(store.issueVouch({ voucherId: "seed-1", voucheeId: "adult-1" })).toEqual({
      ok: false,
      error: "duplicate_vouch",
    });
  });

  test("abuse revocation slashes voucher allowance, cascades abusive outgoing vouches, and suspends repeat bad vouchers", () => {
    const store = new VouchingPrototypeStore({ mode: "strict_vouch_only" });
    store.registerMember({ memberId: "seed-1", isSeedVoucher: true, seedAllowance: 6 });
    store.registerMember({ memberId: "bad-1" });
    store.registerMember({ memberId: "bad-2" });
    store.registerMember({ memberId: "downstream-1" });
    store.registerMember({ memberId: "good-1" });

    expect(store.issueVouch({ voucherId: "seed-1", voucheeId: "bad-1" }).ok).toBe(true);
    expect(store.issueVouch({ voucherId: "seed-1", voucheeId: "bad-2" }).ok).toBe(true);
    expect(store.issueVouch({ voucherId: "bad-1", voucheeId: "downstream-1" }).ok).toBe(true);
    expect(store.evaluateAccess("downstream-1")!.canEnterMatching).toBe(true);

    // First abusive vouchee: revokes incoming vouch + cascades outgoing vouch + slashes voucher by 2
    const report1 = store.revokeForAbuse({ voucheeId: "bad-1", reason: "harassment" });
    expect(report1.revokedIncomingVouchIds).toHaveLength(1);
    expect(report1.revokedOutgoingVouchIds).toHaveLength(1);
    expect(report1.penalizedVoucherIds).toEqual(["seed-1"]);
    expect(report1.suspendedVoucherIds).toEqual([]);

    expect(store.evaluateAccess("bad-1")!.tier).toBe("blocked");
    // Downstream vouchee loses strict-mode access once bad-1's outgoing vouch is revoked
    expect(store.evaluateAccess("downstream-1")!.canEnterMatching).toBe(false);
    // seed-1 started with 6, used 2, slashed 2 -> remaining = 2
    expect(store.allowanceOf("seed-1")).toMatchObject({
      eligibleToVouch: true,
      totalGranted: 4,
      used: 2,
      remaining: 2,
    });

    // Second abusive vouchee hits strict_vouch_only threshold (2) -> seed-1 vouching privileges suspended
    const report2 = store.revokeForAbuse({ voucheeId: "bad-2", reason: "scam" });
    expect(report2.suspendedVoucherIds).toEqual(["seed-1"]);
    expect(store.allowanceOf("seed-1")).toMatchObject({
      eligibleToVouch: false,
      ineligibleReason: "vouching_revoked",
      remaining: 0,
    });
    expect(store.issueVouch({ voucherId: "seed-1", voucheeId: "good-1" })).toEqual({
      ok: false,
      error: "vouching_revoked",
    });
  });

  test("soft_priority_vouch ranks seed and vouched candidates deterministically ahead of unvouched candidates", () => {
    const store = new VouchingPrototypeStore({ mode: "soft_priority_vouch" });
    store.registerMember({ memberId: "seed-1", isSeedVoucher: true });
    store.registerMember({ memberId: "vouched-1" });
    store.registerMember({ memberId: "verified-1", verifiedIdentity: true });
    store.registerMember({ memberId: "open-1" });
    store.issueVouch({ voucherId: "seed-1", voucheeId: "vouched-1" });

    const ranked = store.rankCandidates(
      ["open-1", "verified-1", "vouched-1", "seed-1"],
      { "open-1": 60, "verified-1": 60, "vouched-1": 50, "seed-1": 50 },
    );
    expect(ranked.map(r => r.memberId)).toEqual(["seed-1", "vouched-1", "verified-1", "open-1"]);
    expect(ranked.map(r => r.totalScore)).toEqual([85, 75, 65, 60]);

    // Switching mode dynamically on the same store filters waitlisted members in strict mode
    store.setMode("strict_vouch_only");
    const strictRanked = store.rankCandidates(["open-1", "verified-1", "vouched-1", "seed-1"]);
    expect(strictRanked.map(r => r.memberId)).toEqual(["seed-1", "vouched-1"]);
  });

  test("non-finite counts never yield a NaN allowance that slips past the issue gate", () => {
    const store = new VouchingPrototypeStore({ mode: "two_tier_vouch_or_verify" });
    // A NaN clean-meetup count must not unlock vouching or poison the totals:
    // NaN < minNeeded and NaN remaining < 1 are both false, so an unsanitized
    // NaN would read as eligible with unlimited remaining vouches.
    store.registerMember({ memberId: "nan-meetups", verifiedIdentity: true, cleanMeetups: Number.NaN });
    store.registerMember({ memberId: "friend-1" });
    expect(store.getMember("nan-meetups")!.cleanMeetups).toBe(0);
    expect(store.allowanceOf("nan-meetups")).toMatchObject({
      eligibleToVouch: false,
      ineligibleReason: "needs_clean_meetup",
      earnedFromMeetups: 0,
      remaining: 0,
    });
    expect(store.issueVouch({ voucherId: "nan-meetups", voucheeId: "friend-1" })).toEqual({
      ok: false,
      error: "voucher_not_eligible",
    });

    // Recording a non-finite meetup count credits nothing.
    expect(store.recordCleanMeetup("nan-meetups", Number.NaN)).toBeNull();
    expect(store.recordCleanMeetup("nan-meetups", Number.POSITIVE_INFINITY)).toBeNull();
    expect(store.getMember("nan-meetups")!.cleanMeetups).toBe(0);

    // A NaN seed allowance reads as unset (the mode default), not NaN remaining.
    store.registerMember({ memberId: "nan-seed", isSeedVoucher: true, seedAllowance: Number.NaN });
    const seedAllowance = store.allowanceOf("nan-seed")!;
    expect(seedAllowance.baseAllowance).toBe(
      DEFAULT_VOUCHING_CONFIGS.two_tier_vouch_or_verify.seedVoucherAllowance,
    );
    expect(Number.isFinite(seedAllowance.remaining)).toBe(true);

    // A NaN slash count on a stored record cannot poison the breakdown either.
    const slashed = computeVouchAllowance(
      {
        memberId: "slashed-nan",
        isAdult: true,
        verifiedIdentity: true,
        isSeedVoucher: false,
        cleanMeetups: 2,
        banned: false,
        safetyHold: false,
        vouchingRevoked: false,
        abuseStrikesAsVoucher: 0,
        slashedVouches: Number.NaN,
        joinedAt: 0,
      },
      [],
      new Map(),
      "two_tier_vouch_or_verify",
    );
    expect(slashed).toMatchObject({ slashed: 0, totalGranted: 3, remaining: 3 });
  });
});
