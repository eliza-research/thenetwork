import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-egypt-morocco", () => {
  test("bloo-phone-trunk-zero-egypt-morocco", () => {
    expect(toE164("+20 (0) 2 5550 0101")).toBe("+20255500101");
    expect(toE164("+212 (0) 5 2255 0101")).toBe("+212522550101");
    expect(normalizeAddress("+20 (0) 2 5550 0101")).toBe("+20255500101");
  });
});
