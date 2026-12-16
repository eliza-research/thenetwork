import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-locksmith-security-guard", () => {
  test("corp-demand-licensing-locksmith-security-guard", () => {
    expect(assessRegulatoryFootprint("locksmith callouts", ["a locksmith after a lockout"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("security guard hiring", ["security guards for events"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("locksmith-callouts", ["a locksmith after a lockout"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
