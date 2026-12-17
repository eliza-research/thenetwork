import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";
import { resolveSenderLine } from "../src/line.ts";

describe("bloo-phone-trunk-zero-kenya-nigeria", () => {
  test("bloo-phone-trunk-zero-kenya-nigeria", () => {
    expect(toE164("+254 (0) 20 555 0101")).toBe("+254205550101");
    expect(toE164("+234 (0) 1 555 0101")).toBe("+23415550101");
    expect(normalizeAddress("+254 (0) 20 555 0101")).toBe("+254205550101");
    expect(toE164("+254-(0)-20-555-0101")).toBe("+254205550101"); expect(toE164("+234.(0).1.555.0101")).toBe("+23415550101"); expect(resolveSenderLine({ BLOOIO_FROM: "+254-(0)-20-555-0101", BLOOIO_FROM_NUMBER: "+254205550101" })).toBe("+254205550101"); expect(() => resolveSenderLine({ BLOOIO_FROM: "+254-(0)-20-555-0102", BLOOIO_FROM_NUMBER: "+254205550101" })).toThrow(/differ/);
  });
});
