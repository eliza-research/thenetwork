import { describe, expect, test } from "vitest";
import { MissionsEngine } from "../src/missions.ts";

describe("corp-bandit-blank-arm", () => {
  test("corp-bandit-blank-arm", () => {
    const engine = new MissionsEngine();
    expect(() => engine.recordBanditOutcome(" ", { success: true })).toThrow("armId");
    expect(engine.recordBanditOutcome(" arm-1 ", { success: true }).armId).toBe("arm-1");
    expect(engine.getBanditArmState("arm-1")?.pulls).toBe(1);
    expect(() => engine.selectBanditArm([{ armId: "  " }])).toThrow("at least one arm");
    expect(engine.selectBanditArm([{ armId: " " }, { armId: " a " }], 0)).toBe("a");
    expect(engine.recordMicroBoost({ campaignId: "c1", armId: " ", amountCents: 100 }).ok).toBe(false);
    expect(engine.listBanditArms().map((a) => a.armId)).toEqual(["arm-1"]);
  });
});
