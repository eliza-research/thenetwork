import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("phone trunk zero", () => {
  test("a parenthesised trunk 0 is dropped beyond France and the UK", () => {
    expect(toE164("+49 (0)30 901820")).toBe("+4930901820");
    expect(toE164("0049 (0)30 901820")).toBe("+4930901820");
    expect(toE164("+31 (0)20 123 4567")).toBe("+31201234567");
    expect(toE164("+61 (0)2 1234 5678")).toBe("+61212345678");
    expect(toE164("+353 (0)1 234 5678")).toBe("+35312345678");
    expect(normalizeAddress("+49 (0)30 901820")).toBe(normalizeAddress("+49 30 901820"));
  });

  test("a significant zero stays part of the number", () => {
    expect(toE164("+39 (0)6 1234 5678")).toBe("+390612345678");
    expect(toE164("+1 (0)212 555 0101")).not.toBe("+12125550101");
  });
});
