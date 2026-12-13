import { describe, expect, it } from "vitest";
import { MissionsEngine } from "../src/missions.ts";
describe("recordMicroBoost blank ids", () => {
  it("refuses blank campaign/arm and records a real boost", () => {
    const e = new MissionsEngine();
    expect(e.recordMicroBoost({ campaignId: " ", armId: "a1", amountCents: 100 }).ok).toBe(false);
    expect(e.recordMicroBoost({ campaignId: "c1", armId: "", amountCents: 100 }).ok).toBe(false);
    const good = e.recordMicroBoost({ campaignId: " c1 ", armId: " a1 ", amountCents: 100 });
    expect(good.ok && good.boost.campaignId).toBe("c1");
    expect(e.getBoostStats().totalBoostSpentCents).toBe(100);
  });
});
