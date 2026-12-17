import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-kenya-nigeria", () => {
  test("bloo-phone-trunk-zero-kenya-nigeria", () => {
    expect(toE164("+254 (0) 20 555 0101")).toBe("+254205550101");
    expect(toE164("+234 (0) 1 555 0101")).toBe("+23415550101");
    expect(normalizeAddress("+254 (0) 20 555 0101")).toBe("+254205550101");
  });
});
