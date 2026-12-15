import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("parenthesised trunk 0 after trunk-0 country codes", () => {
  test("the trunk zero is not part of the international number", () => {
    expect(toE164("+49 (0)30 901820 123")).toBe("+4930901820123");
    expect(toE164("+61 (0)412 345 678")).toBe("+61412345678");
    expect(toE164("+353 (0)87 123 4567")).toBe("+353871234567");
    expect(normalizeAddress("0031 (0)6 1234 5678")).toBe("+31612345678");
    expect(toE164("+49 (0)30 901820 123")).toBe(toE164("+49 30 901820 123"));
  });

  test("significant zeros stay significant", () => {
    expect(toE164("+39 (0)6 1234 5678")).toBe("+390612345678");
    expect(toE164("+1 (0)212 555 0101")).not.toBe("+12125550101");
  });
});
