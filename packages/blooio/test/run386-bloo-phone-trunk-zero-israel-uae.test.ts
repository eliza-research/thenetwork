import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-israel-uae", () => {
  test("bloo-phone-trunk-zero-israel-uae", () => {
    expect(toE164("+972 (0) 3 555 0101")).toBe("+97235550101");
    expect(toE164("+971 (0) 4 555 0101")).toBe("+97145550101");
    expect(normalizeAddress("+972 (0) 3 555 0101")).toBe("+97235550101");
  });
});
