import { describe, expect, test } from "vitest";
import { zipForArea } from "../src/packs/love/zips.ts";

describe("zipForArea area spellings", () => {
  test.each([
    ["hells kitchen", "nyc", "10019"],
    ["Hell's Kitchen", "nyc", "10019"],
    ["saint george", "nyc", "10301"],
    ["St. George", "nyc", "10301"],
    ["saint albans", "nyc", "11412"],
    ["saint francis wood", "sf", "94127"],
    ["St. Francis Wood", "sf", "94127"],
  ])("reads %j in %s as zip %s", (area, market, zip) => {
    expect(zipForArea(area, market as never)?.zip).toBe(zip);
  });
});
