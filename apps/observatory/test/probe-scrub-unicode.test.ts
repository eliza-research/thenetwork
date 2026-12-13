import { describe, expect, it } from "vitest";
import { displayName, scrubText } from "../src/scrub.ts";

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
