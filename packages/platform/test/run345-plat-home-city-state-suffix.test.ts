import { describe, expect, test } from "vitest";
import { homeCityOf } from "../src/accounts.ts";

describe("plat-home-city-state-suffix", () => {
  test("plat-home-city-state-suffix", () => {
    expect(homeCityOf("New York, NY")).toBe("nyc");
    expect(homeCityOf("Miami, FL")).toBe("miami");
    expect(homeCityOf("NYC.")).toBe("nyc");
    expect(homeCityOf("nowhere")).toBeUndefined();
    expect(homeCityOf("Miami, FL!")).toBe("miami");
  });
});
