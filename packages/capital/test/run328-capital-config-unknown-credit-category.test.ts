import { describe, expect, test } from "vitest";
import { capitalConfigProblems, DEFAULT_CAPITAL } from "../src/config.ts";

describe("capital-config-unknown-credit-category", () => {
  test("capital-config-unknown-credit-category", () => {
    const cfg = structuredClone(DEFAULT_CAPITAL) as never as { credit: Record<string, number> }; cfg.credit.bonus = 5; expect(capitalConfigProblems(cfg as never).join(" ")).toContain("credit.bonus");
    expect(capitalConfigProblems(structuredClone(DEFAULT_CAPITAL))).toEqual([]);
  });
});
