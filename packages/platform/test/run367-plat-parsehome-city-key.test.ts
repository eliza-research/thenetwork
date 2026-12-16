import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseAttribution, parseHome } from "../src/accounts.ts";

describe("plat-parsehome-city-key", () => {
  test("plat-parsehome-city-key", () => {
    expect(parseHome({ city: "nyc" })).toEqual({ homeCity: "nyc" });
    expect(parseHome({ homeCity: "sf" })).toEqual({ homeCity: "sf" });
    expect(parseHome({ town: "nyc" })).toBeUndefined();
  });
});
