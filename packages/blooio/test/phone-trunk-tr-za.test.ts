import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("phone normalization", () => {
  test("a Turkish or South African number written with a trunk (0) keys as its E.164 number", () => {
    expect(toE164("+90 (0)212 345 6789")).toBe("+902123456789");
    expect(normalizeAddress("0090 (0)212 345 6789")).toBe("+902123456789");
    expect(toE164("+27 (0)21 123 4567")).toBe("+27211234567");
    expect(normalizeAddress("0027 (0)21 123 4567")).toBe("+27211234567");
    // Italy's leading zero is significant and stays.
    expect(toE164("+39 (0)6 1234 5678")).toBe("+390612345678");
  });
});
