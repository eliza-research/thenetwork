import { describe, expect, test } from "vitest";
import { officialGates } from "../src/apps/peon/gates.ts";

describe("sim-peon-gates-empty-safety", () => {
  test("sim-peon-gates-empty-safety", () => {
    { const gates = officialGates([], []); for (const id of ["minors", "unverified", "pay_range"]) expect(gates.find(g => g.id === id)?.pass).toBe(false); }
    { const gates = officialGates([], []); expect(gates.length).toBeGreaterThan(0); expect(gates.find(g => g.id === "hires_vs_keyword")?.pass).toBe(false); }
  });
});
