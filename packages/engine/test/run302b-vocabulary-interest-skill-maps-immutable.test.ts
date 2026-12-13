import { describe, expect, test } from "vitest";
import { interestClusterByTag, skillDefByTag } from "../src/packs/network/vocabulary.ts";

describe("vocabulary lookup maps are immutable", () => {
  test("interest clusters and skill definitions cannot be rewritten through the exports", () => {
    const tag = [...interestClusterByTag.keys()][0]!;
    expect(() => (interestClusterByTag as Map<string, string>).delete(tag)).toThrow();
    expect(() => (interestClusterByTag as Map<string, string>).set("x", "y")).toThrow();
    expect(interestClusterByTag.has(tag)).toBe(true);
    const skill = [...skillDefByTag.keys()][0]!;
    expect(() => (skillDefByTag as Map<string, unknown>).delete(skill)).toThrow();
    expect(skillDefByTag.get(skill)?.tag).toBe(skill);
  });
});
