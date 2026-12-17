import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-armenia-moldova", () => {
  test("bloo-phone-trunk-zero-armenia-moldova", () => {
    expect(toE164("+374 (0) 10 555 0101")).toBe("+374105550101");
    expect(toE164("+373 (0) 22 555 0101")).toBe("+373225550101");
    expect(normalizeAddress("+374 (0) 10 555 0101")).toBe("+374105550101");
  });
});
