import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-price-cents-snake", () => {
  test("net-extract-exchange-price-cents-snake", () => {
    expect(validateUnderstood({ exchange: { side: "offering", price_cents: 500 } }).exchange?.priceCents).toBe(500);
  });
});
