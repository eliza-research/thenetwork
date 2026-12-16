import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-croatia-serbia", () => {
  test("bloo-phone-trunk-zero-croatia-serbia", () => {
    expect(toE164("+385 (0) 1 5550 101")).toBe("+38515550101");
    expect(toE164("+381 (0) 11 5550 101")).toBe("+381115550101");
    expect(normalizeAddress("+385 (0) 1 5550 101")).toBe("+38515550101");
  });
});
