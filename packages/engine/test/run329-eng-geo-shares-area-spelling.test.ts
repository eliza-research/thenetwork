import { describe, expect, test } from "vitest";
import { cityBucketGeo } from "../src/geo.ts";

describe("eng-geo-shares-area-spelling", () => {
  test("eng-geo-shares-area-spelling", () => {
    const w = { get: (id: string) => ({ presence: [{ city: "nyc", areas: [id === "a" ? " Downtown " : "downtown"] }] }) }; expect(cityBucketGeo.sharesArea(w as never, ["a", "b"] as never, "nyc" as never)).toBe(true);
    const w2 = { get: (id: string) => ({ presence: [{ city: "nyc", areas: [id === "a" ? "uptown" : "downtown"] }] }) }; expect(cityBucketGeo.sharesArea(w2 as never, ["a", "b"] as never, "nyc" as never)).toBe(false);
  });
});
