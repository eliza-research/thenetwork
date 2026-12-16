import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseAttribution, parseHome } from "../src/accounts.ts";

describe("plat-parsehome-home-city-snake", () => {
  test("plat-parsehome-home-city-snake", () => {
    expect(parseHome({ home_city: "Chicago" })).toEqual({ homeCity: "chicago" });
    expect(parseHome({ homeCity: "Chicago" })).toEqual({ homeCity: "chicago" });
  });
});
