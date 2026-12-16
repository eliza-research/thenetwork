import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-switzerland-austria", () => {
  test("bloo-phone-trunk-zero-switzerland-austria", () => {
    expect(toE164("+41 (0) 44 668 18 00")).toBe("+41446681800");
    expect(toE164("+43 (0) 1 588 00")).toBe("+43158800");
    expect(normalizeAddress("+41 (0) 44 668 18 00")).toBe("+41446681800");
    expect(toE164("+41-(0)-44 668 18 00")).toBe("+41446681800");
    expect(toE164("+43.(0).1 588 00")).toBe("+43158800");
  });
});
