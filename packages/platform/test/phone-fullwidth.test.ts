import { describe, expect, test } from "vitest";
import { normalizePhone } from "../src/phone.ts";

describe("normalizePhone fullwidth spellings", () => {
  test("fullwidth digits and punctuation read as the same number", () => {
    expect(normalizePhone("２１２５５５０１０１")).toBe("+12125550101");
    expect(normalizePhone("＋１（２１２）５５５－０１０１")).toBe("+12125550101");
  });
  test("ascii and invalid numbers are unchanged", () => {
    expect(normalizePhone("(212) 555-0101")).toBe("+12125550101");
    expect(normalizePhone("(012) 555-0101")).toBeUndefined();
  });
});
