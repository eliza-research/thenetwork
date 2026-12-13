import { describe, expect, test } from "vitest";
import { MissionsEngine } from "../src/missions.ts";
describe("selectBanditArm tracked trimming", () => {
  test("a padded stopped arm is excluded and winners return trimmed", () => {
    const engine = new MissionsEngine();
    for (let i = 0; i < 25; i++) engine.recordBanditOutcome("arm1", { success: false, stopped: true });
    expect(engine.selectBanditArm([{ armId: " arm1 ", rewardRate: 1 }, { armId: "arm2", rewardRate: 0 }], 0)).toBe("arm2");
    expect(engine.selectBanditArm([{ armId: " arm2 ", rewardRate: 1 }], 0)).toBe("arm2");
  });
});
