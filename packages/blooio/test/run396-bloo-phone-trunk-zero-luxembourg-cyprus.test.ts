import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-luxembourg-cyprus", () => {
  test("bloo-phone-trunk-zero-luxembourg-cyprus", () => {
    expect(toE164("+352 (0) 27 555 101")).toBe("+35227555101");
    expect(toE164("+357 (0) 22 555101")).toBe("+35722555101");
    expect(normalizeAddress("+352 (0) 27 555 101")).toBe("+35227555101");
  });
});
