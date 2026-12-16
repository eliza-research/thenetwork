import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-indonesia-malaysia", () => {
  test("bloo-phone-trunk-zero-indonesia-malaysia", () => {
    expect(toE164("+62 (0) 21 5550 0101")).toBe("+622155500101");
    expect(toE164("+60 (0) 3 5550 0101")).toBe("+60355500101");
    expect(normalizeAddress("+62 (0) 21 5550 0101")).toBe("+622155500101");
    expect(toE164("+62-(0)-21 5550 0101")).toBe("+622155500101");
    expect(toE164("+60.(0).3 5550 0101")).toBe("+60355500101");
  });
});
