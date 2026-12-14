import { describe, expect, test } from "vitest";
import { cityBucketGeo } from "../src/geo.ts";

describe("eng-geo-blank-area", () => {
  test("eng-geo-blank-area", () => {
    const w = { get: () => ({ presence: [{ city: "nyc", areas: ["", "  "] }] }) } as never;
    expect(cityBucketGeo.sharesArea(w, ["a", "b"] as never, "nyc" as never)).toBe(false);
    const w2 = { get: () => ({ presence: [{ city: "nyc", areas: ["Mission"] }] }) } as never;
    expect(cityBucketGeo.sharesArea(w2, ["a", "b"] as never, "nyc" as never)).toBe(true);
  });
});
