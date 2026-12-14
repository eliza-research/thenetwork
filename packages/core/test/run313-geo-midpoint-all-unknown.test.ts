import { describe, expect, test } from "vitest";
import { chooseFairMidpoint } from "../src/cities.ts";

describe("geo-midpoint-all-unknown", () => {
  test("geo-midpoint-all-unknown", () => {
    expect(chooseFairMidpoint("sf", ["", "nowhere"])).toBeUndefined();
    expect(chooseFairMidpoint("sf", ["Mission District"])).toBeDefined();
  });
});
