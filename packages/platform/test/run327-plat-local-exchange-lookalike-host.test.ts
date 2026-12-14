import { describe, expect, test } from "vitest";
import { parameterizeLocalExchangeUrl } from "../src/external-recs/local-exchange.ts";

describe("plat-local-exchange-lookalike-host", () => {
  test("plat-local-exchange-lookalike-host", () => {
    expect(parameterizeLocalExchangeUrl("https://fakestreeteasy.com/for-rent", { city: "nyc", maxBudgetCents: 200000 })).not.toContain("price="); expect(parameterizeLocalExchangeUrl("https://notzillow.com/homes", { city: "nyc", maxBudgetCents: 200000 })).not.toContain("maxPrice=");
    expect(parameterizeLocalExchangeUrl("https://www.streeteasy.com/for-rent", { city: "nyc", maxBudgetCents: 200000 })).toContain("price=-2000");
  });
});
