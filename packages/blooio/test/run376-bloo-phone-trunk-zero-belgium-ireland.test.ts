import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-belgium-ireland", () => {
  test("bloo-phone-trunk-zero-belgium-ireland", () => {
    expect(toE164("+32 (0) 2 555 01 01")).toBe("+3225550101");
    expect(toE164("+353 (0) 1 555 0101")).toBe("+35315550101");
    expect(normalizeAddress("+32 (0) 2 555 01 01")).toBe("+3225550101");
    expect(toE164("+32-(0)-2 555 01 01")).toBe("+3225550101");
    expect(toE164("+353.(0).1 555 0101")).toBe("+35315550101");
  });
});
