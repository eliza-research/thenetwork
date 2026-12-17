import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("phone normalization", () => {
  test("a German, Dutch, Australian, Irish or Belgian number written with a trunk (0) keys as its E.164 number", () => {
    expect(toE164("+49 (0)30 123456")).toBe("+4930123456");
    expect(normalizeAddress("0049 (0)30 123456")).toBe("+4930123456");
    expect(toE164("+31 (0)20 123 4567")).toBe("+31201234567");
    expect(toE164("+61 (0)2 1234 5678")).toBe("+61212345678");
    expect(toE164("+353 (0)1 234 5678")).toBe("+35312345678");
    expect(toE164("+32 (0)2 123 45 67")).toBe("+3221234567");
    // Italy's leading zero is significant and stays.
    expect(toE164("+39 (0)6 1234 5678")).toBe("+390612345678");
  });
});
