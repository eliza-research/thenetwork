import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-bangladesh-srilanka", () => {
  test("bloo-phone-trunk-zero-bangladesh-srilanka", () => {
    expect(toE164("+880 (0) 2 5550 0101")).toBe("+880255500101");
    expect(toE164("+94 (0) 11 555 0101")).toBe("+94115550101");
    expect(normalizeAddress("+880 (0) 2 5550 0101")).toBe("+880255500101");
  });
});
