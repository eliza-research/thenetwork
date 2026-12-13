import { describe, expect, test } from "vitest";
import { cityBucketGeo } from "../src/geo.ts";

describe("cityBucketGeo freeze", () => {
  test("the geo model and its methods are frozen", () => {
    expect(Object.isFrozen(cityBucketGeo)).toBe(true);
    expect(() => (cityBucketGeo as { markets: unknown }).markets = () => []).toThrow();
    expect(typeof cityBucketGeo.location).toBe("function");
    expect(typeof cityBucketGeo.overlap).toBe("function");
    expect(typeof cityBucketGeo.sharesArea).toBe("function");
  });
});
