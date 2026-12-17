import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-malaysia-myanmar", () => {
  test("bloo-phone-trunk-zero-malaysia-myanmar", () => {
    expect(toE164("+60 (0) 3 5555 0101")).toBe("+60355550101");
    expect(toE164("+95 (0) 1 555 0101")).toBe("+9515550101");
    expect(normalizeAddress("+60 (0) 3 5555 0101")).toBe("+60355550101");
  });
});
