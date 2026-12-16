import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-japan-korea", () => {
  test("bloo-phone-trunk-zero-japan-korea", () => {
    expect(toE164("+81 (0) 3 5550 0101")).toBe("+81355500101");
    expect(toE164("+82 (0) 2 555 0101")).toBe("+8225550101");
    expect(normalizeAddress("+81 (0) 3 5550 0101")).toBe("+81355500101");
  });
});
