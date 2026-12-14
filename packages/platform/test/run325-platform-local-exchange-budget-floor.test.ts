import { describe, expect, test } from "vitest";
import { parameterizeLocalExchangeUrl } from "../src/external-recs/local-exchange.ts";

describe("platform-local-exchange-budget-floor", () => {
  test("platform-local-exchange-budget-floor", () => {
    const url = parameterizeLocalExchangeUrl("https://www.zillow.com/homes/", { city: "nyc", maxBudgetCents: 199 }); expect(new URL(url).searchParams.get("maxPrice")).toBe("1");
    const exact = parameterizeLocalExchangeUrl("https://www.zillow.com/homes/", { city: "nyc", maxBudgetCents: 200000 }); expect(new URL(exact).searchParams.get("maxPrice")).toBe("2000");
  });
});
