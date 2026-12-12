// spec/corpMissions.md, "Mission admission enforces adult 18+ eligibility, zero VoIP, outcome-only proof, FTC Part 465 compliance, CA AB 5, USD rail, and lifetime caps"

import { describe, expect, it } from "vitest";
import {
  EXTENDED_COMEDY_SCRIPTS,
  lintVideoScript,
  STARTER_COMEDY_SCRIPTS,
} from "../src/video-factory.ts";

describe("Issue #1690: Pre-render FTC Part 465, NY Civil Rights §§ 50-51 likeness, and street jurisdiction linter", () => {
  const baseScript = STARTER_COMEDY_SCRIPTS[0]!;

  it("keeps all starter and extended comedy scripts passing the pre-render linter", () => {
    for (const script of [...STARTER_COMEDY_SCRIPTS, ...EXTENDED_COMEDY_SCRIPTS]) {
      const res = lintVideoScript(script);
      expect(res.pass, `${script.id}: ${res.errors.join("; ")}`).toBe(true);
    }
  });

  it("blocks synthetic AI consumer testimonials and sentiment-conditioned rewards under FTC Part 465", () => {
    const fakeReviewText = lintVideoScript({
      ...baseScript,
      dialogue: "As a real customer, I personally tried slop.date and loved my honest 5-star review.",
    });
    expect(fakeReviewText.pass).toBe(false);
    expect(fakeReviewText.errors.some((e) => e.includes("synthetic_ai_testimonial_violation"))).toBe(true);

    const flagSynthetic = lintVideoScript({
      ...baseScript,
      isConsumerTestimonial: true,
      isSyntheticAvatar: true,
    });
    expect(flagSynthetic.pass).toBe(false);
    expect(flagSynthetic.errors.some((e) => e.includes("synthetic_ai_testimonial_violation"))).toBe(true);

    const sentimentReward = lintVideoScript({
      ...baseScript,
      dialogue: "Leave a 5-star review to get $20 cash back — positive review required!",
    });
    expect(sentimentReward.pass).toBe(false);
    expect(sentimentReward.errors.some((e) => e.includes("sentiment_conditioned_reward_violation"))).toBe(true);
  });

  it("requires a verified sober 18+ mobile likeness release when featuring real humans (NY Civil Rights §§ 50-51)", () => {
    const missingRelease = lintVideoScript({
      ...baseScript,
      featuresRealHuman: true,
      likenessRelease: null,
    });
    expect(missingRelease.pass).toBe(false);
    expect(missingRelease.errors.some((e) => e.includes("missing_likeness_release"))).toBe(true);

    const minorSubject = lintVideoScript({
      ...baseScript,
      featuresRealHuman: true,
      likenessRelease: {
        releaseId: "rel_minor",
        subjectAge: 17,
        soberVerified: true,
        signedAtIso: "2026-11-01T18:00:00Z",
        mobileAttachmentRef: "r2://releases/rel_minor.pdf",
      },
    });
    expect(minorSubject.pass).toBe(false);
    expect(minorSubject.errors.some((e) => e.includes("minor_likeness_release_violation"))).toBe(true);

    const unsoberSubject = lintVideoScript({
      ...baseScript,
      featuresRealHuman: true,
      likenessRelease: {
        releaseId: "rel_bar",
        subjectAge: 26,
        soberVerified: false,
        signedAtIso: "2026-11-01T23:00:00Z",
        mobileAttachmentRef: "r2://releases/rel_bar.pdf",
      },
    });
    expect(unsoberSubject.pass).toBe(false);
    expect(unsoberSubject.errors.some((e) => e.includes("unverified_sober_likeness_release"))).toBe(true);

    const validRelease = lintVideoScript({
      ...baseScript,
      featuresRealHuman: true,
      likenessRelease: {
        releaseId: "rel_ok",
        subjectAge: 27,
        soberVerified: true,
        signedAtIso: "2026-11-01T16:00:00Z",
        mobileAttachmentRef: "r2://releases/rel_ok.pdf",
      },
    });
    expect(validRelease.pass).toBe(true);
  });

  it("enforces NYC sidewalk-only, California AB 5 W-2 agency, and London UK EPA 1990 Schedule 3A permit rules", () => {
    const validRelease = {
      releaseId: "rel_street",
      subjectAge: 28,
      soberVerified: true,
      signedAtIso: "2026-11-01T15:00:00Z",
      mobileAttachmentRef: "r2://releases/rel_street.pdf",
    };

    // NYC requires sidewalkOnly === true
    const nycBad = lintVideoScript({
      ...baseScript,
      isStreetProduction: true,
      likenessRelease: validRelease,
      streetJurisdiction: { city: "nyc", sidewalkOnly: false },
    });
    expect(nycBad.pass).toBe(false);
    expect(nycBad.errors.some((e) => e.includes("nyc_sidewalk_only_violation"))).toBe(true);

    const nycOk = lintVideoScript({
      ...baseScript,
      isStreetProduction: true,
      likenessRelease: validRelease,
      streetJurisdiction: { city: "nyc", sidewalkOnly: true },
    });
    expect(nycOk.pass).toBe(true);

    // SF/LA require CA AB5 W-2 agency routing
    const sfBad = lintVideoScript({
      ...baseScript,
      isStreetProduction: true,
      likenessRelease: validRelease,
      streetJurisdiction: { city: "sf", w2AgencyRouted: false },
    });
    expect(sfBad.pass).toBe(false);
    expect(sfBad.errors.some((e) => e.includes("ca_ab5_w2_agency_violation"))).toBe(true);

    const laOk = lintVideoScript({
      ...baseScript,
      isStreetProduction: true,
      likenessRelease: validRelease,
      streetJurisdiction: { city: "la", w2AgencyRouted: true },
    });
    expect(laOk.pass).toBe(true);

    // London requires UK EPA 1990 Schedule 3A permit ID
    const londonBad = lintVideoScript({
      ...baseScript,
      isStreetProduction: true,
      likenessRelease: validRelease,
      streetJurisdiction: { city: "london", ukEpa1990PermitId: "" },
    });
    expect(londonBad.pass).toBe(false);
    expect(londonBad.errors.some((e) => e.includes("london_epa1990_permit_violation"))).toBe(true);

    const londonOk = lintVideoScript({
      ...baseScript,
      isStreetProduction: true,
      likenessRelease: validRelease,
      streetJurisdiction: { city: "london", ukEpa1990PermitId: "UK-EPA1990-S3A-4412" },
    });
    expect(londonOk.pass).toBe(true);
  });
});
