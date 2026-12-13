import { describe, expect, it } from "vitest";
import { MissionsEngine } from "../src/missions.ts";
describe("recordBanditOutcome arm id", () => {
  it("blank arm throws, padded arm records under the trimmed id", () => {
    const e = new MissionsEngine();
    expect(() => e.recordBanditOutcome(" ", { success: true })).toThrow(/non-empty/);
    expect(e.recordBanditOutcome(" a1 ", { success: true }).armId).toBe("a1");
    expect(e.getBanditArmState("a1")?.pulls).toBe(1);
  });
});
