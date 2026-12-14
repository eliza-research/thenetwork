import { describe, expect, test } from "vitest";
import { parameterizeLocalExchangeUrl } from "../src/external-recs/local-exchange.ts";

describe("platform-localexchange-budget-floor", () => {
  test("platform-localexchange-budget-floor", () => {
    const url = parameterizeLocalExchangeUrl("https://newyork.craigslist.org/search/apa", { city: "nyc", maxBudgetCents: 150_050 });
    expect(url).toContain("max_price=1500");
  });
});
