import { describe, expect, test } from "vitest";
import { PRIVATE_DISCLOSURES } from "../src/taxonomy.ts";

describe("sim-taxonomy-disclosures-freeze", () => {
  test("sim-taxonomy-disclosures-freeze", () => {
    expect(Object.isFrozen(PRIVATE_DISCLOSURES)).toBe(true); expect(() => { (PRIVATE_DISCLOSURES as string[]).push("injected"); }).toThrow();
    expect(PRIVATE_DISCLOSURES.length).toBeGreaterThan(0); expect(PRIVATE_DISCLOSURES[0]).toContain("divorce");
  });
});
