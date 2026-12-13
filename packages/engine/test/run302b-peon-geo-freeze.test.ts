import { describe, expect, test } from "vitest";
import { businessGeo, peonGeo } from "../src/packs/business/rules.ts";

describe("peonGeo freeze", () => {
  test("the geo model and its methods are frozen", () => {
    expect(Object.isFrozen(peonGeo)).toBe(true);
    expect(() => (peonGeo as { sharesArea: unknown }).sharesArea = () => true).toThrow();
    expect(typeof peonGeo.location).toBe("function");
    expect(businessGeo).toBe(peonGeo);
  });
});
