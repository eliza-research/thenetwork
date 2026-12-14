import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("validateUnderstood exchange priceCents digit string", () => {
  test("a digit-string price reads like the numeric price", () => {
    expect(validateUnderstood({ exchange: { side: "offering", priceCents: 5000 } }).exchange?.priceCents).toBe(5000);
    expect(validateUnderstood({ exchange: { side: "offering", priceCents: "5000" } }).exchange?.priceCents).toBe(5000);
    expect(validateUnderstood({ exchange: { side: "offering", priceCents: " 250 " } }).exchange?.priceCents).toBe(250);
  });

  test("a non-digit or out-of-range price still throws instead of being guessed", () => {
    expect(() => validateUnderstood({ exchange: { priceCents: "fifty" } })).toThrow("bad_exchange_price");
    expect(() => validateUnderstood({ exchange: { priceCents: "50.00" } })).toThrow("bad_exchange_price");
    expect(() => validateUnderstood({ exchange: { priceCents: 50.5 } })).toThrow("bad_exchange_price");
    expect(() => validateUnderstood({ exchange: { priceCents: "-5" } })).toThrow("bad_exchange_price");
  });
});
