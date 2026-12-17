import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-estonia-latvia", () => {
  test("bloo-phone-trunk-zero-estonia-latvia", () => {
    expect(toE164("+372 (0) 5555 0101")).toBe("+37255550101");
    expect(toE164("+371 (0) 67 555 101")).toBe("+37167555101");
    expect(normalizeAddress("+372 (0) 5555 0101")).toBe("+37255550101");
  });
});
