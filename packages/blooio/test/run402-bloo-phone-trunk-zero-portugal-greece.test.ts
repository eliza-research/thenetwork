import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-portugal-greece", () => {
  test("bloo-phone-trunk-zero-portugal-greece", () => {
    expect(toE164("+351 (0) 21 555 0101")).toBe("+351215550101");
    expect(toE164("+30 (0) 21 0555 0101")).toBe("+302105550101");
    expect(normalizeAddress("+351 (0) 21 555 0101")).toBe("+351215550101");
  });
});
