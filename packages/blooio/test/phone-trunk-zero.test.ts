import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("parenthesised trunk 0 after a trunk-0 country code", () => {
  test("the trunk 0 is not part of the international number", () => {
    expect(toE164("+49 (0)30 901820")).toBe("+4930901820");
    expect(normalizeAddress("0049 (0)30 901820")).toBe("+4930901820");
    expect(toE164("+31 (0)20 123 4567")).toBe("+31201234567");
    expect(toE164("+61 (0)2 5550 1234")).toBe("+61255501234");
    expect(toE164("+41 (0)44 123 45 67")).toBe("+41441234567");
    expect(toE164("+353 (0)1 234 5678")).toBe("+35312345678");
  });

  test("the (0) spelling shares the key of the canonical spelling", () => {
    expect(toE164("+49 (0)30 901820")).toBe(toE164("+49 30 901820"));
    expect(normalizeAddress("+61 (0)2 5550 1234")).toBe(normalizeAddress("+61255501234"));
  });

  test("a significant zero stays part of the number", () => {
    expect(toE164("+39 (0)6 1234 5678")).toBe("+390612345678");
    expect(toE164("+1 (0)212 555 0101")).not.toBe("+12125550101");
    expect(toE164("+44 (0)20 7946 0958")).toBe("+442079460958");
    expect(toE164("+33 (0)1 42 68 53 00")).toBe("+33142685300");
  });
});
