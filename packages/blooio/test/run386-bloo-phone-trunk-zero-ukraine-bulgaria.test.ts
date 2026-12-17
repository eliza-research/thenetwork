import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-ukraine-bulgaria", () => {
  test("bloo-phone-trunk-zero-ukraine-bulgaria", () => {
    expect(toE164("+380 (0) 44 555 0101")).toBe("+380445550101");
    expect(toE164("+359 (0) 2 555 0101")).toBe("+35925550101");
    expect(normalizeAddress("+380 (0) 44 555 0101")).toBe("+380445550101");
  });
});
