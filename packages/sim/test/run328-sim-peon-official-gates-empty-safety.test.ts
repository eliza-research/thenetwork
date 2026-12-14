import { describe, expect, test } from "vitest";
import { officialGates } from "../src/apps/peon/gates.ts";

describe("sim-peon-official-gates-empty-safety", () => {
  test("sim-peon-official-gates-empty-safety", () => {
    const gates = officialGates([], []); expect(gates.find(g => g.id === "minors")?.pass).toBe(false); expect(gates.find(g => g.id === "unverified")?.pass).toBe(false); expect(gates.find(g => g.id === "scam_reach")?.pass).toBe(false);
  });
});
