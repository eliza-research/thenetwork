import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-netherlands-denmark", () => {
  test("bloo-phone-trunk-zero-netherlands-denmark", () => {
    expect(toE164("+31 (0) 20 555 0101")).toBe("+31205550101");
    expect(toE164("+45 (0) 33 55 01 01")).toBe("+4533550101");
    expect(normalizeAddress("+31 (0) 20 555 0101")).toBe("+31205550101");
    expect(toE164("+31-(0)-20 555 0101")).toBe("+31205550101");
    expect(toE164("+31.(0).20 555 0101")).toBe("+31205550101");
    expect(toE164("+45-(0)-33 55 01 01")).toBe("+4533550101");
    expect(toE164("0031 (0) 20 555 0101")).toBe("+31205550101");
  });
});
