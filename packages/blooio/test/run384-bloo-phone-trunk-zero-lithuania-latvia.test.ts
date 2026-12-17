import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-lithuania-latvia", () => {
  test("bloo-phone-trunk-zero-lithuania-latvia", () => {
    expect(toE164("+370 (0) 5 555 0101")).toBe("+37055550101");
    expect(toE164("+371 (0) 67 555 010")).toBe("+37167555010");
    expect(normalizeAddress("+370 (0) 5 555 0101")).toBe("+37055550101");
  });
});
