import { describe, expect, test } from "vitest";
import { findNeighborhood, resolveCity } from "../src/cities.ts";

describe("neighborhood names with an apostrophe", () => {
  test("Hell's Kitchen resolves like its hells kitchen alias spelling", () => {
    expect(findNeighborhood("nyc", "Hell's Kitchen")?.name).toBe("Midtown West / Hudson Yards");
    expect(findNeighborhood("nyc", "Hell\u2019s Kitchen")?.name).toBe("Midtown West / Hudson Yards");
    expect(findNeighborhood("nyc", "hells kitchen")?.name).toBe("Midtown West / Hudson Yards");
    expect(resolveCity("Hell's Kitchen")).toBe("nyc");
  });

  test("other area spellings are unchanged", () => {
    expect(findNeighborhood("nyc", "Williamsburg")?.name).toBe("Williamsburg");
    expect(findNeighborhood("nyc", "St. George")?.name).toBe("St. George / Staten Island");
    expect(findNeighborhood("nyc", "not a real neighborhood")).toBeUndefined();
    expect(resolveCity("Williamsburg")).toBe("nyc");
  });
});
