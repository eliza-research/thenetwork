import { describe, expect, test } from "vitest";
import { normalizePhone } from "../src/phone.ts";

describe("normalizePhone fullwidth input", () => {
  test("a number typed entirely with fullwidth digits and punctuation normalizes", () => {
    expect(normalizePhone("（２１２）５５５－０１０１")).toBe("+12125550101");
    expect(normalizePhone("＋１ ４１５ ５５５ ０１３２")).toBe("+14155550132");
  });

  test("ascii numbers still normalize and invalid fullwidth numbers stay refused", () => {
    expect(normalizePhone("(212) 555-0101")).toBe("+12125550101");
    expect(normalizePhone("０１２５５５０１０１")).toBeUndefined();
    expect(normalizePhone("２１２５５５０１０")).toBeUndefined();
    expect(normalizePhone("２１２-ＣＡＬＬ-ＮＯＷ")).toBeUndefined();
  });
});
