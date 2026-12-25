import { describe, expect, test } from "vitest";
import { parameterizeLocalExchangeUrl } from "../src/external-recs/local-exchange.ts";

describe("parameterizeLocalExchangeUrl budget cap", () => {
  test("a whole-dollar cap never exceeds the stated maximum budget", () => {
    const url = parameterizeLocalExchangeUrl("https://streeteasy.com/for-rent/nyc", {
      city: "nyc",
      maxBudgetCents: 199_950,
    });
    expect(new URL(url).searchParams.get("price")).toBe("-1999");
  });

  test("an exact dollar budget is kept", () => {
    const url = parameterizeLocalExchangeUrl("https://streeteasy.com/for-rent/nyc", {
      city: "nyc",
      maxBudgetCents: 200_000,
    });
    expect(new URL(url).searchParams.get("price")).toBe("-2000");
  });
});
