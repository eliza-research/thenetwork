import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-architect-engineer", () => {
  test("corp-demand-licensing-architect-engineer", () => {
    expect(assessRegulatoryFootprint("architect referrals", ["an architect for the extension"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("professional engineer signoff", ["a professional engineer for the plans"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("architect-referrals", ["an architect for the extension"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
