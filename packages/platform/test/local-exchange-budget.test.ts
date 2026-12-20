import { describe, expect, test } from "vitest";
import { parameterizeLocalExchangeUrl } from "../src/external-recs/local-exchange.ts";

describe("local exchange deep-link budget", () => {
  test("a cents budget is never rounded up past the member maximum", () => {
    const url = parameterizeLocalExchangeUrl("https://newyork.craigslist.org/search/sss", {
      city: "nyc",
      maxBudgetCents: 19_950,
    });
    expect(new URL(url).searchParams.get("max_price")).toBe("199");
  });

  test("a budget under one dollar sets no whole-dollar cap", () => {
    const url = parameterizeLocalExchangeUrl("https://newyork.craigslist.org/search/sss", {
      city: "nyc",
      maxBudgetCents: 99,
    });
    expect(new URL(url).searchParams.has("max_price")).toBe(false);
  });
});
