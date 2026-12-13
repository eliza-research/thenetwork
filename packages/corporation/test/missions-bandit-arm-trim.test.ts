import { describe, expect, test } from "vitest";
import { MissionsEngine } from "../src/missions.ts";
describe("MissionsEngine bandit arm trimming", () => {
  test("padded outcome and boost land on one arm", () => {
    const engine = new MissionsEngine();
    engine.recordBanditOutcome(" arm1 ", { success: true });
    expect(engine.getBanditArmState("arm1")?.pulls).toBe(1);
    const boost = engine.recordMicroBoost({ campaignId: "cmp1", armId: " arm1 ", amountCents: 100 });
    expect(boost.ok).toBe(true);
    if (boost.ok) expect(boost.boost.armId).toBe("arm1");
    expect(engine.listBanditArms()).toHaveLength(1);
    expect(engine.getBanditArmState(" arm1 ")?.spentCents).toBe(100);
  });
});
