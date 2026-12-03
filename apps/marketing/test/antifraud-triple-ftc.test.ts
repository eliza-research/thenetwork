import { describe, expect, test } from "vitest";
import { AntiFraudEngine } from "../src/antifraud.ts";
import type { Clock } from "../src/types.ts";

describe("AntiFraudEngine Triple-FTC quarantine", () => {
  const clock: Clock = { now: () => Date.parse("2026-12-01T12:00:00.000Z") };

  test("quarantines claims failing non-spoken Triple-FTC signals", () => {
    const af = new AntiFraudEngine({ clock });
    const decision = af.evaluateClaim({
      campaignId: "camp-ftc-nonspoken",
      personKey: "person-1",
      workerId: null,
      taskId: null,
      vestingTier: 4,
      amountCents: 10_000,
      phoneLineType: "postpaid",
      priorLifetimeCents: 0,
      annualWorkerCents: 0,
      hasW9: true,
      createdAtIso: new Date(clock.now()).toISOString(),
      requireTripleFtc: true,
      tripleFtc: {
        nativeCommercialToggle: false,
        visualOverlayAdTag: false,
        spokenDisclosure: true,
        captionOrTranscript: "Great app!",
      },
    });
    expect(decision.allowed).toBe(false);
    expect(decision.status).toBe("quarantined");
    expect(decision.adjudicationDueIso).not.toBeNull();
    expect(decision.reasons).toContain("missing_native_paid_partnership_toggle");
    expect(decision.reasons).toContain("missing_visual_ad_overlay");
    expect(decision.reasons).toContain("transcript_missing_explicit_ad_or_sponsored_tag");
  });
});
