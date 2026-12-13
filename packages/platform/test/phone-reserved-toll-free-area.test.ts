import { describe, expect, test } from "vitest";
import { normalizePhone } from "../src/phone.ts";

describe("reserved toll-free area codes", () => {
  test("does not read a reserved toll-free area code as a US/CA number", () => {
    for (const area of ["822", "880", "881", "882", "883", "884", "885", "886", "887", "889"]) {
      expect(normalizePhone(`+1 ${area}-234-5678`)).toBeUndefined();
    }
    expect(normalizePhone("+1 800-234-5678")).toBeUndefined();
  });

  test("keeps geographic US and Canadian numbers", () => {
    expect(normalizePhone("+1 212-234-5678")).toBe("+12122345678");
    expect(normalizePhone("+1 416-234-5678")).toBe("+14162345678");
    expect(normalizePhone("+1 801-234-5678")).toBe("+18012345678");
    expect(normalizePhone("+1 878-234-5678")).toBe("+18782345678");
  });
});
