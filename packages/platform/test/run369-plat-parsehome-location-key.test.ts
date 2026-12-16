import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseHome } from "../src/accounts.ts";

describe("plat-parsehome-location-key", () => {
  test("plat-parsehome-location-key", () => {
    expect(parseHome({ location: "nyc" })).toEqual({ homeCity: "nyc" });
    expect(parseHome({ homeCity: "sf" })).toEqual({ homeCity: "sf" });
    expect(parseHome({ town: "nyc" })).toBeUndefined();
  });
});
