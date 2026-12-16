import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-philippines-pakistan", () => {
  test("bloo-phone-trunk-zero-philippines-pakistan", () => {
    expect(toE164("+63 (0) 2 8555 0101")).toBe("+63285550101");
    expect(toE164("+92 (0) 21 3555 0101")).toBe("+922135550101");
    expect(normalizeAddress("+63 (0) 2 8555 0101")).toBe("+63285550101");
  });
});
