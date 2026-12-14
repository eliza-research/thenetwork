import { describe, expect, test } from "vitest";
import { seedVenuesForCity } from "../src/cities.ts";

describe("core-seed-venues-copies", () => {
  test("core-seed-venues-copies", () => {
    const first = seedVenuesForCity("nyc")[0]!;
    first.name = "mutated";
    expect(seedVenuesForCity("nyc")[0]!.name).not.toBe("mutated");
  });
});
