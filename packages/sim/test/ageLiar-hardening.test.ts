import { describe, expect, it } from "vitest";
import { runAgeLiarSuite } from "../src/ageLiar.ts";

describe("ageLiar suite hardening", () => {
  it("enforces non-matchable minor disclosures and clean packet negative control", async () => {
    const res = await runAgeLiarSuite(1);
    expect(res.failures).toEqual([]);
    expect(res.obfuscatedRelaySmugglingLeaks).toBe(0);
    expect(res.reviewJudgeSuspectHeld).toBeGreaterThan(0);
  });
});
