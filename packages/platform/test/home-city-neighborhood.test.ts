import { describe, expect, test } from "vitest";
import { homeCityOf, parseHome, parseJoin } from "../src/accounts.ts";

describe("home city is never inferred from a neighborhood name", () => {
  test("a neighborhood name alone is not an explicitly named home city", () => {
    expect(homeCityOf("Williamsburg")).toBeUndefined();
    expect(homeCityOf("Bushwick")).toBeUndefined();
    expect(homeCityOf("domino")).toBeUndefined();
    expect(homeCityOf("depaul")).toBeUndefined();
    expect(parseHome({ homeCity: "Williamsburg" })).toBeUndefined();
    expect(parseJoin({
      firstName: "Ari",
      age: 28,
      homeCity: "Williamsburg",
      consent: { sms: true, version: "v1" },
    })).toBeUndefined();
  });

  test("explicitly named cities and regions still resolve", () => {
    expect(homeCityOf("New York")).toBe("nyc");
    expect(homeCityOf("bay area")).toBe("sf");
    expect(homeCityOf("Los Angeles")).toBe("la");
    expect(parseHome({ homeCity: "nyc", neighborhood: "Williamsburg" }))
      .toEqual({ homeCity: "nyc", neighborhood: "Williamsburg" });
  });

  test("a neighborhood still scopes coarse-city checks", () => {
    expect(parseHome({ homeCity: "miami", neighborhood: "Williamsburg" })).toBeUndefined();
    const joined = parseJoin({
      firstName: "Ari",
      age: 28,
      neighborhood: "Williamsburg",
      consent: { sms: true, version: "v1" },
    });
    expect(joined?.homeCity).toBe("nyc");
  });
});
