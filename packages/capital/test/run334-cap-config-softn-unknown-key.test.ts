import { describe, expect, test } from "vitest";
import { capitalConfigProblems, DEFAULT_CAPITAL } from "../src/config.ts";

describe("cap-config-softn-unknown-key", () => {
  test("cap-config-softn-unknown-key", () => {
    const cfg = structuredClone(DEFAULT_CAPITAL) as never as typeof DEFAULT_CAPITAL & { antiGaming: { categorySoftN: Record<string, number> } }; cfg.antiGaming.categorySoftN.bogus = 1;
    expect(capitalConfigProblems(cfg).some(p => p.includes("categorySoftN.bogus"))).toBe(true);
    expect(capitalConfigProblems(structuredClone(DEFAULT_CAPITAL))).toEqual([]);
  });
});
