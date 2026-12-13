import { describe, expect, test } from "vitest";
import { ALL_COMPLIANCE_MODES } from "../src/compliance-runtime.ts";

describe("compliance modes freeze", () => {
  test("the mode list is frozen", () => {
    expect(Object.isFrozen(ALL_COMPLIANCE_MODES)).toBe(true);
    expect(() => (ALL_COMPLIANCE_MODES as string[]).push("anything_goes")).toThrow();
    expect(ALL_COMPLIANCE_MODES).toContain("official_api_opt_in");
  });
});
