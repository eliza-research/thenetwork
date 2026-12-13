import { describe, expect, test } from "vitest";
import { EXTENDED_OUTREACH_PLATFORMS, getPlatformPlaybook, PLATFORM_PLAYBOOKS } from "../src/platform-playbooks.ts";

describe("marketing platform playbooks", () => {
  test("the platform list and playbooks cannot be mutated through their exports", () => {
    expect(Object.isFrozen(EXTENDED_OUTREACH_PLATFORMS)).toBe(true);
    expect(Object.isFrozen(PLATFORM_PLAYBOOKS)).toBe(true);
    expect(Object.isFrozen(PLATFORM_PLAYBOOKS.reddit)).toBe(true);
    expect(() => {
      (PLATFORM_PLAYBOOKS.reddit as { dailyOutboundCap: number }).dailyOutboundCap = 999;
    }).toThrow();
    expect(getPlatformPlaybook("reddit").dailyOutboundCap).toBe(5);
    expect(getPlatformPlaybook("reddit").coldDmAllowed).toBe(false);
  });
});
