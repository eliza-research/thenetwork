import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { Rng } from "../../core/src/rng.ts";
import { DemandExchangeEngine } from "../src/demand-exchange.ts";

describe("demand-exchange merchant calibration copies", () => {
  test("mutating a returned merchant does not rewrite stored calibration samples", () => {
    const clock = new SimClock(Date.UTC(2026, 11, 13, 5, 0, 0));
    const dex = new DemandExchangeEngine({ clock, rng: new Rng("dex-cal-copy") });
    dex.registerMerchant("m_cal", "Calibration Pro");

    const adm = dex.admitStage1({
      merchantId: "m_cal",
      memberId: "adult_cal",
      memberAge: 32,
      expectedUtility: 88,
      holdoutBucket: 45,
    });
    expect(adm.ok).toBe(true);
    if (!adm.ok) return;
    expect(
      dex.deliverOffer({
        offerId: adm.offer.offerId,
        merchantId: "m_cal",
        memberId: "adult_cal",
        memberAge: 32,
        bidCents: 300,
        conciergeText: "Quality follow-up check.",
      }).ok,
    ).toBe(true);
    const out = dex.recordOutcome({
      offerId: adm.offer.offerId,
      merchantId: "m_cal",
      satisfied: true,
      disputed: false,
      simPct: 88,
      actualPct: 80,
    });
    expect(out.ok).toBe(true);
    if (!out.ok) return;

    const before = dex.getCalibrationSummary("m_cal");
    expect(before.sampleCount).toBe(1);

    out.merchant.calibrationSamples[0]!.driftPct = 999;
    const fetched = dex.getMerchant("m_cal");
    fetched!.calibrationSamples[0]!.driftPct = 555;
    dex.listMerchants()[0]!.calibrationSamples[0]!.driftPct = 444;

    expect(dex.getCalibrationSummary("m_cal")).toEqual(before);
    expect(dex.getMerchant("m_cal")!.calibrationSamples[0]!.driftPct).toBe(before.maxDriftPct);
  });
});
