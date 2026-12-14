import { describe, expect, test } from "vitest";
import { homeCityOf } from "../src/accounts.ts";

describe("home-city-trailing-punctuation", () => {
  test("home-city-trailing-punctuation", () => {
    expect(homeCityOf("New York.")).toBe("nyc");
    expect(homeCityOf("SF.")).toBe("sf");
    expect(homeCityOf("L.A.")).toBe("la");
    expect(homeCityOf("New York")).toBe("nyc");
  });
});
