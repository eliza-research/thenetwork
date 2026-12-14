import { describe, expect, test } from "vitest";
import { brandIdFor } from "../src/brand/landing.ts";

describe("ui-brand-id-map-frozen", () => {
  test("ui-brand-id-map-frozen", () => {
    expect(Object.isFrozen(brandIdFor)).toBe(true);
    expect(Object.keys(brandIdFor).length).toBeGreaterThan(0);
  });
});
