import { describe, expect, test } from "vitest";
import { displayName, scrubText } from "../src/scrub.ts";

describe("scrubText groupings split by unicode dashes", () => {
  test("masks card, SSN and phone groupings split by en/em dash or minus sign", () => {
    for (const dash of ["\u2013", "\u2014", "\u2212"]) {
      expect(scrubText(`card 4111${dash}1111${dash}1111${dash}1111 here`, false)).toBe("card [card] here");
      expect(scrubText(`card 4111 ${dash} 1111 ${dash} 1111 ${dash} 1111 here`, false)).toBe("card [card] here");
      expect(scrubText(`ssn 123${dash}45${dash}6789 here`, false)).toBe("ssn [ssn] here");
      expect(scrubText(`call 212${dash}555${dash}0102 tonight`, false)).toBe("call [phone] tonight");
      expect(displayName(`212${dash}555${dash}0102 Maya`, false)).toBe("[phone] M.");
    }
  });

  test("leaves unicode-dash prose, dates and ranges untouched and reveal mode unchanged", () => {
    expect(scrubText("2026\u201312\u201308 and 100\u2013200 people", false)).toBe("2026\u201312\u201308 and 100\u2013200 people");
    expect(scrubText("nothing\u2014really", false)).toBe("nothing\u2014really");
    expect(scrubText("card 4111\u20131111\u20131111\u20131111", true)).toBe("card 4111\u20131111\u20131111\u20131111");
  });
});
