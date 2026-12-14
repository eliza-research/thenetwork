import { describe, expect, test } from "vitest";
import { scrubText } from "../src/scrub.ts";

describe("scrubText fullwidth contact details", () => {
  test("masks contact details written in fullwidth ASCII", () => {
    // The leak guard folds fullwidth text with NFKC (core guard.ts plain()),
    // so these are contact details to findLeaks; the staff console must not
    // show them whole just because scrubText matched on the raw string.
    expect(scrubText("reach me ｍａｙａ＠example.com please", false)).toBe("reach me [email] please");
    expect(scrubText("ｉｎｓｔａ： ｍａｙａ．ｒｏｓｅ", false)).toBe("ｉｎｓｔａ： [handle]");
    expect(scrubText("call ２１２-５５５-０１０２ tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("site ｅｘａｍｐｌｅ．ｃｏｍ／ｘ here", false)).toBe("site [link] here");
  });

  test("masks a contact detail typed into a free-text profile field", () => {
    // Neighborhood (home_area) and occupation are member-supplied free text
    // (join/correct-home accept any string up to 80 chars); real.ts now runs
    // them through scrubText like bio instead of showing them raw.
    expect(scrubText("Williamsburg 212-555-0102", false)).toBe("Williamsburg [phone]");
    expect(scrubText("maya@example.com", false)).toBe("[email]");
    expect(scrubText("Williamsburg", false)).toBe("Williamsburg");
    expect(scrubText("Williamsburg 212-555-0102", true)).toBe("Williamsburg 212-555-0102");
  });

  test("leaves ordinary fullwidth prose alone", () => {
    expect(scrubText("ｍｅｅｔ ａｔ ｔｈｅ ｐａｒｋ", false)).toBe("ｍｅｅｔ ａｔ ｔｈｅ ｐａｒｋ");
  });
});
