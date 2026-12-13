import { describe, expect, test } from "vitest";
import { DATING_DEFAULT_OPTIONS, SLOP_DEFAULT_OPTIONS } from "../src/packs/dating/options.ts";

describe("SLOP_DEFAULT_OPTIONS freeze", () => {
  test("the default options and nested parts are frozen", () => {
    expect(Object.isFrozen(SLOP_DEFAULT_OPTIONS)).toBe(true);
    expect(Object.isFrozen(SLOP_DEFAULT_OPTIONS.trust)).toBe(true);
    expect(Object.isFrozen(SLOP_DEFAULT_OPTIONS.safetyCues)).toBe(true);
    expect(() => (SLOP_DEFAULT_OPTIONS as { safetyGate: boolean }).safetyGate = false).toThrow();
    expect(SLOP_DEFAULT_OPTIONS.safetyGate).toBe(true);
    expect(DATING_DEFAULT_OPTIONS).toBe(SLOP_DEFAULT_OPTIONS);
  });
});
