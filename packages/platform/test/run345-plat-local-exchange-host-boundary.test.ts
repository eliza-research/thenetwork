import { describe, expect, test } from "vitest";
import { parameterizeLocalExchangeUrl } from "../src/external-recs/local-exchange.ts";

describe("plat-local-exchange-host-boundary", () => {
  test("plat-local-exchange-host-boundary", () => {
    expect(parameterizeLocalExchangeUrl("https://notzillow.com/homes", { city: "nyc", maxBudgetCents: 200000 })).not.toContain("maxPrice");
    expect(parameterizeLocalExchangeUrl("https://www.zillow.com/homes", { city: "nyc", maxBudgetCents: 200000 })).toContain("maxPrice=2000");
  });
});
