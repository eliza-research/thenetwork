import { describe, expect, test } from "vitest";
import { parameterizeLocalExchangeUrl } from "../src/external-recs/local-exchange.ts";

describe("local exchange host matching", () => {
  test("a lookalike host gets no trusted parameters, a real subdomain does", () => {
    const params = { city: "nyc" as never, maxBudgetCents: 200_000 };
    const evil = parameterizeLocalExchangeUrl("https://evilstreeteasy.com/for-rent", params);
    expect(evil).not.toContain("price=");
    const real = parameterizeLocalExchangeUrl("https://www.streeteasy.com/for-rent", params);
    expect(real).toContain("price=-2000");
  });
});
