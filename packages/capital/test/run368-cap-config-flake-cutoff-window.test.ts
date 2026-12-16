import { describe, expect, test } from "vitest";
import { DEFAULT_CAPITAL, capitalConfigProblems } from "../src/config.ts";

describe("cap-config-flake-cutoff-window", () => {
  test("cap-config-flake-cutoff-window", () => {
    const cfg = { ...DEFAULT_CAPITAL, flake: { ...DEFAULT_CAPITAL.flake, cancelCutoffHours: 24 * 100, forgivenessWindowDays: 90 } };
    expect(capitalConfigProblems(cfg).join(" ")).toContain("cancelCutoffHours");
    expect(capitalConfigProblems(DEFAULT_CAPITAL)).toEqual([]);
  });
});
