import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-iceland-malta", () => {
  test("bloo-phone-trunk-zero-iceland-malta", () => {
    expect(toE164("+354 (0) 555 0101")).toBe("+3545550101");
    expect(toE164("+356 (0) 21 555 101")).toBe("+35621555101");
    expect(normalizeAddress("+354 (0) 555 0101")).toBe("+3545550101");
  });
});
