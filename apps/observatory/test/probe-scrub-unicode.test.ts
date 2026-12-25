import { describe, expect, it } from "vitest";
import { displayName, scrubText } from "../src/scrub.ts";

/** Mathematical-bold digits (𝟎 is U+1D7CE): each digit is a surrogate pair, 2 UTF-16 units. */
const mathBold = (s: string) => s.replace(/\d/g, d => String.fromCodePoint(0x1d7ce + Number(d)));
/** Osmanya digits (𐒠 is U+104A0): also astral-plane, 2 UTF-16 units each. */
const osmanya = (s: string) => s.replace(/\d/g, d => String.fromCodePoint(0x104a0 + Number(d)));

describe("probe unicode-digit scrubbing", () => {
  it("masks ascii phone", () => {
    expect(scrubText("call me at 212-555-0102 please", false)).toBe("call me at [phone] please");
  });
  it("masks arabic-indic phone", () => {
    expect(scrubText("call me at ٢١٢-٥٥٥-٠١٠٢ please", false)).toBe("call me at [phone] please");
  });
  it("masks fullwidth phone", () => {
    expect(scrubText("call me at ２１２５５５０１０２ please", false)).toBe("call me at [phone] please");
  });
  it("masks devanagari phone", () => {
    expect(scrubText("call me at २१२-५५५-०१०२ please", false)).toBe("call me at [phone] please");
  });
  it("masks mathematical-bold phone", () => {
    expect(scrubText(`call me at ${mathBold("212-555-0102")} please`, false)).toBe("call me at [phone] please");
  });
  it("masks mathematical-bold card", () => {
    expect(scrubText(`card ${mathBold("4123 4567 8901 2345")}`, false)).toBe("card [card]");
  });
  it("masks osmanya phone", () => {
    expect(scrubText(`call me at ${osmanya("212-555-0102")} please`, false)).toBe("call me at [phone] please");
  });
  it("masks ascii phone after an astral digit", () => {
    expect(scrubText(`my number is ${mathBold("123")} and call 212-555-0102`, false)).toBe(
      `my number is ${mathBold("123")} and call [phone]`,
    );
  });
  it("displayName hides mathematical-bold first token", () => {
    expect(displayName(`${mathBold("2125550102")} Smith`, false)).toBe("[phone] S.");
  });
  it("masks arabic-indic card", () => {
    expect(scrubText("card ٤١٢٣ ٤٥٦٧ ٨٩٠١ ٢٣٤٥", false)).toBe("card [card]");
  });
  it("masks arabic-indic ssn", () => {
    expect(scrubText("ssn ١٢٣-٤٥-٦٧٨٩", false)).toBe("ssn [ssn]");
  });
  it("displayName hides unicode-digit first token", () => {
    expect(displayName("٢١٢٥٥٥٠١٠٢ Smith", false)).toBe("[phone] S.");
  });
});
