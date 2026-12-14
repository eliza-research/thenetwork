import { describe, expect, test } from "vitest";
import { bootConfigProblems } from "../src/env.ts";

const problems = (extra: Record<string, string>) =>
  bootConfigProblems({ PLATFORM_ENV: "production", ...extra });

describe("bootConfigProblems dev switch values", () => {
  test("false spellings do not count as a set dev switch", () => {
    const out = problems({
      PLATFORM_DEV_A: "0", PLATFORM_DEV_B: "false", PLATFORM_DEV_C: "No",
      PLATFORM_DEV_D: " off ", PLATFORM_DEV_E: "",
    });
    expect(out.some((p) => p.includes("PLATFORM_DEV_"))).toBe(false);
  });

  test("true spellings and other values still count", () => {
    for (const value of ["1", "true", "yes", "on", "enabled"]) {
      const out = problems({ PLATFORM_DEV_A: value });
      expect(out).toContain("unset PLATFORM_DEV_A (dev only)");
    }
  });
});
