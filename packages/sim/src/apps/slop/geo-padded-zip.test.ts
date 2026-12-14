import { describe, expect, it } from "vitest";
import { zipMiles } from "./geo.ts";
describe("zipMiles padded zip", () => {
  it("reads a padded zip as the zip it names", () => {
    expect(zipMiles(" 94103 ", "94103")).toBe(0);
    expect(zipMiles("94103", " 10003")).toBe(zipMiles("94103", "10003"));
    expect(Number.isFinite(zipMiles(" 94103", "10003 "))).toBe(true);
  });
});
