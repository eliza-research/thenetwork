import { expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { AutonomousCorporation } from "../src/index.ts";

test("the autonomous day skips a suppressed sponsor without billing a session", async () => {
  const corp = new AutonomousCorporation({ clock: new SimClock(Date.UTC(2026, 11, 13, 12)), seed: "video-opt-out" });
  const call = (counterpartyName: string, onSuppressionList: boolean) => ({
    counterpartyName,
    callId: counterpartyName,
    onSuppressionList,
    kind: "OutreachSponsor" as const,
    relationship: "PreExistingWarm" as const,
    accreditedVerified: false,
    recipientAge: 34,
    isB2BContact: true,
    hasExplicitOptIn: true,
    initialCostCents: 90,
    meteredDeltaCents: 180,
    twoPartyConsent: false,
  });
  const report = await corp.runAutonomousDay({
    city: "nyc",
    activeMau: 100,
    baseRevenueCents: 10000,
    infraCostCents: 500,
    videoCalls: [call("stopped", true), call("eligible", false)],
  });
  expect(corp.videoOutreach.getCall("stopped")).toBeUndefined();
  expect(corp.videoOutreach.getCall("eligible")?.state.phase).toBe("CallEnded");
  expect(report.videoCallSpentCents).toBe(270);
});
