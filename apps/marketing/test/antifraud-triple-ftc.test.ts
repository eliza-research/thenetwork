import { describe, expect, test, vi } from "vitest";
import { AntiFraudEngine, evaluateTripleFtc } from "../src/antifraud.ts";
import { tryDeterministicRoute } from "../src/llm-cache.ts";
import { lintVideoScript, STARTER_COMEDY_SCRIPTS } from "../src/video-factory.ts";
import { CrowdsourcingEngine } from "../src/crowdsourcing.ts";
import { MemoryMarketingStore } from "../src/store.ts";
import type { Clock } from "../src/types.ts";

describe("AntiFraudEngine Triple-FTC quarantine & Lookup risk gating", () => {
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

  test("rejects claims flagged by phoneLookupBlocked or smsPumpingRiskScore >= 75", () => {
    const af = new AntiFraudEngine({ clock });
    const baseInput = {
      campaignId: "camp-lookup-risk",
      personKey: "person-lookup-1",
      workerId: null,
      taskId: null,
      vestingTier: 4 as const,
      amountCents: 5_000,
      phoneLineType: "postpaid" as const,
      priorLifetimeCents: 0,
      annualWorkerCents: 0,
      hasW9: true,
      createdAtIso: new Date(clock.now()).toISOString(),
    };

    const blocked = af.evaluateClaim({ ...baseInput, phoneLookupBlocked: true });
    expect(blocked.allowed).toBe(false);
    expect(blocked.status).toBe("rejected");
    expect(blocked.reasons).toContain("twilio_phone_lookup_blocked");

    const highPump = af.evaluateClaim({
      ...baseInput,
      personKey: "person-lookup-2",
      smsPumpingRiskScore: 75,
    });
    expect(highPump.allowed).toBe(false);
    expect(highPump.status).toBe("rejected");
    expect(highPump.reasons.some((r) => r.includes("sms_pumping_risk_high"))).toBe(true);

    const lowPump = af.evaluateClaim({
      ...baseInput,
      personKey: "person-lookup-3",
      smsPumpingRiskScore: 40,
    });
    expect(lowPump.allowed).toBe(true);
    expect(lowPump.status).toBe("approved");
  });

  test("CrowdsourcingEngine runs antiFraud before live fiat dispatch and never lets unknown mask prior voip", async () => {
    const store = new MemoryMarketingStore({ clock, hashKey: "test-af-hash-key" });
    const campaign = await store.createCampaign({
      slug: "af-pre-fiat",
      name: "AF Pre-Fiat",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 500_000,
      dailyCapCents: 100_000,
      maxTaskCents: 50_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    const worker = await store.upsertHuman({
      role: "street_worker",
      displayLabel: "Worker VoIP",
      handleOrEmailHmac: "worker-voip-1",
      channel: "email",
      city: "nyc",
      lowestAge: 28,
    });
    const task = await store.createTask({
      campaignId: campaign.id,
      assigneeHumanId: worker.id,
      assigneeAgeYears: 28,
      taskKind: "street_fliering",
      title: "SoHo flier shift",
      briefText: "Hand out fliers.",
      vendorChannel: "rentahuman",
      tier: 4,
      amountCents: 5_000,
      payoutRail: "fiat_stripe",
      status: "shift_active",
    });

    // Prior VoIP claim recorded for this worker.
    await store.createAntiFraudClaim({
      campaignId: campaign.id,
      taskId: null,
      workerId: worker.id,
      personKey: worker.handleOrEmailHmac,
      vestingTier: 4,
      amountCents: 1_000,
      phoneLineType: "voip",
      status: "rejected",
      reason: "voip_disallowed",
    });

    const dispatch = vi.fn().mockResolvedValue({ kind: "confirmed", externalRef: "tr_should_not_run" });
    const crowdsourcing = new CrowdsourcingEngine({
      store,
      clock,
      antiFraud: new AntiFraudEngine({ clock }),
      fiatPayoutTransport: {
        dispatch,
        lookup: vi.fn().mockResolvedValue({ kind: "unknown" }),
      },
      env: { NODE_ENV: "test", MARKETING_HASH_KEY: "test-af-hash-key" },
    });

    const res = await crowdsourcing.submitAndEvaluateProof({
      taskId: task.id,
      proofKind: "street_shift",
      evidenceUrl: "https://example.com/proof.jpg",
      ftcDisclosed: true,
      geoTimeValid: true,
      shiftDone: true,
      workerAge: 28,
      phoneLineType: "unknown",
      authorizePayout: true,
    });

    expect(res.approved).toBe(true);
    expect(res.payoutAuthorized).toBe(false);
    expect(res.payoutError).toContain("voip");
    expect(dispatch).not.toHaveBeenCalled();
  });

  test("a negated FTC tag is not a disclosure on any marketing surface", () => {
    const negatedCaptions = [
      "Unsponsored by anyone, just my honest take.",
      "This isn't sponsored by The Network.",
      "No paid partnership here, I bought it myself.",
      "This isn't an #ad, honest review.",
      "Never sponsored by anyone.",
    ];
    for (const captionOrTranscript of negatedCaptions) {
      const result = evaluateTripleFtc({
        nativeCommercialToggle: true,
        visualOverlayAdTag: true,
        spokenDisclosure: true,
        captionOrTranscript,
      });
      expect(result.passed, captionOrTranscript).toBe(false);
      expect(result.missingSignals).toContain(
        "transcript_missing_explicit_ad_or_sponsored_tag",
      );
    }
    expect(
      evaluateTripleFtc({
        nativeCommercialToggle: true,
        visualOverlayAdTag: true,
        spokenDisclosure: true,
        captionOrTranscript: "Sponsored by The Network. #ad",
      }).passed,
    ).toBe(true);

    const lint = tryDeterministicRoute({
      prompt:
        "LINT_SCRIPT: Sponsored content ahead. This isn't sponsored by anyone, honest clip.",
    });
    expect(lint?.data.pass).toBe(false);
    expect(lint?.data.errors).toContain("missing_ftc_disclosure");

    const firstScript = STARTER_COMEDY_SCRIPTS[0]!;
    const negatedScript = lintVideoScript({
      ...firstScript,
      sponsored: true,
      ftcDisclosureText: "Unsponsored by anyone",
      spokenFtcDisclosure: "This isn't sponsored by anyone",
      visualFtcOverlay: "No paid partnership",
      nativePaidToggle: true,
    });
    expect(negatedScript.errors.some((e) => e.includes("missing_ftc_disclosure"))).toBe(true);
    expect(
      negatedScript.errors.some((e) => e.includes("missing_spoken_ftc_disclosure")),
    ).toBe(true);
    expect(
      negatedScript.errors.some((e) => e.includes("missing_visual_ftc_overlay")),
    ).toBe(true);
  });
});
