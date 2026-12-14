import { describe, expect, test } from "vitest";
import { businessVectors, peonVectors } from "../src/packs/business/match.ts";

describe("business pack vectors", () => {
  test("cannot be mutated through the export", () => {
    expect(peonVectors).toBe(businessVectors);
    expect(Object.isFrozen(businessVectors)).toBe(true);
    expect(() => { (businessVectors as Record<string, unknown>).tags = undefined; }).toThrow(TypeError);
  });
});
