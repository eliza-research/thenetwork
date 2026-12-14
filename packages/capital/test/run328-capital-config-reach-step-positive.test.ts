import { describe, expect, test } from "vitest";
import { capitalConfigProblems, DEFAULT_CAPITAL } from "../src/config.ts";

describe("capital-config-reach-step-positive", () => {
  test("capital-config-reach-step-positive", () => {
    const cfg = structuredClone(DEFAULT_CAPITAL); cfg.levers.reach.step = 0; expect(capitalConfigProblems(cfg).join(" ")).toContain("levers.reach.step");
    expect(capitalConfigProblems(structuredClone(DEFAULT_CAPITAL))).toEqual([]);
  });
});
