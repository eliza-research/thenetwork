import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("phone normalization", () => {
  test("a Finnish or Swedish number written with a trunk (0) keys as its E.164 number", () => {
    expect(toE164("+358 (0)9 1234 567")).toBe("+35891234567");
    expect(normalizeAddress("00358 (0)9 1234 567")).toBe("+35891234567");
    expect(toE164("+46 (0)8 123 456")).toBe("+468123456");
    expect(normalizeAddress("0046 (0)8 123 456")).toBe("+468123456");
    // Italy's leading zero is significant and stays.
    expect(toE164("+39 (0)6 1234 5678")).toBe("+390612345678");
  });
});
