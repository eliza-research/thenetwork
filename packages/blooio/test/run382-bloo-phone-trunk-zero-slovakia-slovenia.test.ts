import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-slovakia-slovenia", () => {
  test("bloo-phone-trunk-zero-slovakia-slovenia", () => {
    expect(toE164("+421 (0) 2 5550 0101")).toBe("+421255500101");
    expect(toE164("+386 (0) 1 555 0101")).toBe("+38615550101");
    expect(normalizeAddress("+421 (0) 2 5550 0101")).toBe("+421255500101");
  });
});
