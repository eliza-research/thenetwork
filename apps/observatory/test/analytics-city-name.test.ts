import { describe, expect, test } from "vitest";
import { parseAnalyticsFilter } from "../src/analytics.ts";

const cityOf = (raw: string) =>
  parseAnalyticsFilter(new URL(`https://obs.example.test/analytics?city=${encodeURIComponent(raw)}`), "ntwrk").city;

describe("analytics city filter", () => {
  test("a city name reads as its city id", () => {
    expect(cityOf("New York")).toBe("nyc");
    expect(cityOf("san francisco")).toBe("sf");
    expect(cityOf(" Los Angeles ")).toBe("la");
  });

  test("ids and all keep their reading", () => {
    expect(cityOf("nyc")).toBe("nyc");
    expect(cityOf("Chicago")).toBe("chicago");
    expect(cityOf("all")).toBeUndefined();
  });
});
