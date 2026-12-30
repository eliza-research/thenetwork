import { describe, expect, test } from "vitest";
import { cityBucketGeo } from "../src/geo.ts";

const world = (areasById: Record<string, string[]>) => ({
  get: (id: string) => ({ presence: [{ city: "nyc", areas: areasById[id] ?? [] }] }),
}) as never;

describe("cityBucketGeo.sharesArea with blank areas", () => {
  test("two members whose only area is blank do not share an area", () => {
    expect(cityBucketGeo.sharesArea(world({ a: [""], b: ["  "] }), ["a", "b"] as never, "nyc" as never)).toBe(false);
  });

  test("a real shared area still counts, padding aside", () => {
    expect(cityBucketGeo.sharesArea(world({ a: [" park "], b: ["park"] }), ["a", "b"] as never, "nyc" as never)).toBe(true);
    expect(cityBucketGeo.sharesArea(world({ a: ["park"], b: ["beach"] }), ["a", "b"] as never, "nyc" as never)).toBe(false);
  });
});
