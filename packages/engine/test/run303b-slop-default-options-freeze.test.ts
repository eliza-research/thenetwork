import { describe, expect, test } from "vitest";
import { datingOptions, SLOP_DEFAULT_OPTIONS } from "../src/packs/dating/options.ts";

describe("dating default options freeze", () => {
  test("the defaults and nested groups are frozen", () => {
    expect(Object.isFrozen(SLOP_DEFAULT_OPTIONS)).toBe(true);
    expect(Object.isFrozen(SLOP_DEFAULT_OPTIONS.trust)).toBe(true);
    expect(Object.isFrozen(SLOP_DEFAULT_OPTIONS.safetyCues)).toBe(true);
    expect(() => (SLOP_DEFAULT_OPTIONS as { safetyGate: boolean }).safetyGate = false).toThrow();
    expect(SLOP_DEFAULT_OPTIONS.safetyGate).toBe(true);
    expect(datingOptions({ asks: false }).asks).toBe(false);
    expect(datingOptions().safetyGate).toBe(true);
  });
});
