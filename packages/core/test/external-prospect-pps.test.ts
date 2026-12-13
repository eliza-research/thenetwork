import { describe, expect, it } from "vitest";
import { scoreExternalProspect } from "../src/externalMatchmaker.ts";
import { scoreVipProspect } from "../../../apps/marketing/src/vip-engine.ts";

describe("scoreExternalProspect (6-dimension PPS) & scoreVipProspect demand context", () => {
  it("fails closed on underage, HS/minor bio cues, scam/OF bios, new bots, suppressed tombstones, and peon isolation", () => {
    expect(scoreExternalProspect({ statedAge: 17, estimatedFitProb: 0.9 }).eligible).toBe(false);
    expect(scoreExternalProspect({ statedAge: 17, estimatedFitProb: 0.9 }).blockReasons).toContain("underage_stated");

    const hsCue = scoreExternalProspect({ bioText: "Class of 2028 | AP Calc & track", estimatedFitProb: 0.9 });
    expect(hsCue.eligible).toBe(false);
    expect(hsCue.pps).toBe(0);
    expect(hsCue.blockReasons).toContain("minor_cue_detected");

    const scamBio = scoreExternalProspect({ bioText: "DM for collab | crypto signals t.me/fastgains", estimatedFitProb: 0.9 });
    expect(scamBio.eligible).toBe(false);
    expect(scamBio.blockReasons).toContain("spam_or_scam_bio");

    const bot = scoreExternalProspect({ accountAgeDays: 3, estimatedFitProb: 0.9 });
    expect(bot.eligible).toBe(false);
    expect(bot.blockReasons).toContain("new_bot_account");

    const suppressed = scoreExternalProspect({ suppressed: true, estimatedFitProb: 0.9 });
    expect(suppressed.eligible).toBe(false);
    expect(suppressed.blockReasons).toContain("suppressed_tombstone");

    const peonIsolated = scoreExternalProspect({ app: "peon", estimatedFitProb: 0.9 });
    expect(peonIsolated.eligible).toBe(false);
    expect(peonIsolated.blockReasons).toContain("app_isolation_blocked");
  });

  it("folds Unicode look-alikes in the pre-contact minor and scam bio screen", () => {
    // Fullwidth, Cyrillic homoglyph, spaced-letter and leet spellings of the
    // same cues the ASCII screen blocks must not pass as eligible.
    for (const bioText of [
      "Ｃｌａｓｓ ｏｆ ２０２８ | ＡＰ Ｃａｌｃ",
      "clаss of 2028",
      "h i g h s c h o o l senior",
      "ｕｎｄｅｒ １８ btw",
    ]) {
      const r = scoreExternalProspect({ bioText, estimatedFitProb: 0.9 });
      expect(r.eligible, bioText).toBe(false);
      expect(r.blockReasons, bioText).toContain("minor_cue_detected");
    }
    for (const bioText of [
      "ＤＭ ｆｏｒ ｃｏｌｌａｂ",
      // Spaced letters fold to the joined spelling dmforcollab; the
      // per-word spaced form keeps "d m" as a two-letter token the fold
      // does not collapse, so the cue must accept it too.
      "d m f o r c o l l a b",
      "d m  f o r  c o l l a b",
      "0nlyfans link in bio",
      "crypt0 signals",
    ]) {
      const r = scoreExternalProspect({ bioText, estimatedFitProb: 0.9 });
      expect(r.eligible, bioText).toBe(false);
      expect(r.blockReasons, bioText).toContain("spam_or_scam_bio");
    }
    // Controls: an adult bio and a past class year stay eligible.
    expect(scoreExternalProspect({ bioText: "Brooklyn climber & weekly run club organizer, 29", estimatedFitProb: 0.9 }).eligible).toBe(true);
    expect(scoreExternalProspect({ bioText: "Class of 2015 reunion organizer", estimatedFitProb: 0.9 }).eligible).toBe(true);
  });

  it("ranks scarce supply-gap, high-fit, warm community hosts above liquid low-fit or high-ban-risk prospects", () => {
    const scarceWarmHost = scoreExternalProspect({
      app: "slop",
      statedAge: 29,
      bioText: "Brooklyn climber & weekly run club organizer",
      accountAgeDays: 420,
      supplyGap: { unmetRequests: 18, activeSupply: 6, medianWaitWeeks: 3 },
      openMemberFitScores: [680, 620, 590],
      responsiveness: { daysSinceActive: 1, isInboundOrWarm: true, hookSpecificityCount: 3, channelReplyPrior: 0.7 },
      networkLift: { vipPrestigeScore: 80, unlockedOpenIntentCount: 4, isCommunityHost: true },
      channelBudget: { copyReportRisk: 5, touchesUsedToday: 1, dailyCap: 8, rollingNegRate20: 0.02, degradeThreshold: 0.25 },
    });

    const liquidColdRisky = scoreExternalProspect({
      app: "slop",
      statedAge: 29,
      bioText: "NYC",
      accountAgeDays: 100,
      supplyGap: { unmetRequests: 1, activeSupply: 40, medianWaitWeeks: 0 },
      openMemberFitScores: [380],
      responsiveness: { daysSinceActive: 28, isInboundOrWarm: false, hookSpecificityCount: 0, channelReplyPrior: 0.2 },
      networkLift: { vipPrestigeScore: 10, unlockedOpenIntentCount: 1, isCommunityHost: false },
      channelBudget: { copyReportRisk: 60, touchesUsedToday: 7, dailyCap: 8, rollingNegRate20: 0.22, degradeThreshold: 0.25, personaDegraded: true },
    });

    const zeroFit = scoreExternalProspect({
      app: "slop",
      statedAge: 31,
      openMemberFitScores: [],
    });

    expect(scarceWarmHost.eligible).toBe(true);
    expect(scarceWarmHost.admitted).toBe(true);
    expect(scarceWarmHost.pps).toBeGreaterThan(liquidColdRisky.pps * 3);
    expect(zeroFit.admitted).toBe(false);
    expect(zeroFit.pps).toBe(0);
  });

  it("keeps scoreVipProspect backwards-compatible when demand context is omitted and incorporates it when present", () => {
    const base = scoreVipProspect({
      primarySourceAuthority: "tier1_filing",
      citationsOrStarsOrFundingScore: 80,
      recentWithin18Months: true,
      inTargetCity: true,
      proofOfWorkHook: "Led a 120-person NYC civic climate lab and published open transit datasets",
    });
    expect(base.priorityScore).toBeUndefined();
    expect(base.score).toBe(94);

    const highDemand = scoreVipProspect({
      primarySourceAuthority: "tier1_filing",
      citationsOrStarsOrFundingScore: 80,
      recentWithin18Months: true,
      inTargetCity: true,
      proofOfWorkHook: "Led a 120-person NYC civic climate lab and published open transit datasets",
      demandUrgency: 1.9,
      estimatedFitProb: 0.9,
      replyLikelihood: 0.8,
      channelBanRisk: 0.05,
    });
    const highBanRisk = scoreVipProspect({
      primarySourceAuthority: "tier1_filing",
      citationsOrStarsOrFundingScore: 80,
      recentWithin18Months: true,
      inTargetCity: true,
      proofOfWorkHook: "Led a 120-person NYC civic climate lab and published open transit datasets",
      demandUrgency: 0.3,
      estimatedFitProb: 0.2,
      replyLikelihood: 0.2,
      channelBanRisk: 2.5,
    });
    expect(highDemand.priorityScore).toBeDefined();
    expect(highDemand.priorityScore!).toBeGreaterThan(highBanRisk.priorityScore!);
    expect(highDemand.score).toBeGreaterThan(highBanRisk.score);
  });
});
