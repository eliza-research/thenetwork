import { describe, expect, test } from "vitest";
import { scrubText } from "../src/scrub.ts";

describe("scrubText combined-separator card and SSN groupings", () => {
  test("masks groupings split by padded, doubled, or non-breaking separators", () => {
    // Pasting from a table or document pads the hyphen/dot with spaces or tabs,
    // doubles the space, or uses non-breaking spaces; the single-separator
    // masks left every digit of these groupings whole on the staff console.
    expect(scrubText("card 4111 - 1111 - 1111 - 1111 here", false)).toBe("card [card] here");
    expect(scrubText("card 4111  1111  1111  1111 here", false)).toBe("card [card] here");
    expect(scrubText("card 4111\t-\t1111\t-\t1111\t-\t1111 here", false)).toBe("card [card] here");
    expect(scrubText("card 4111\u00a01111\u00a01111\u00a01111 here", false)).toBe("card [card] here");
    expect(scrubText("card 4111.1111-1111 1111 here", false)).toBe("card [card] here");
    expect(scrubText("ssn 123 - 45 - 6789 here", false)).toBe("ssn [ssn] here");
    expect(scrubText("ssn 123  45  6789 here", false)).toBe("ssn [ssn] here");
    expect(scrubText("ssn 123\t-\t45\t-\t6789 here", false)).toBe("ssn [ssn] here");
    expect(scrubText("ssn 123\u00a045\u00a06789 here", false)).toBe("ssn [ssn] here");
  });

  test.each([
    ["commas", ","],
    ["slashes", "/"],
    ["underscores", "_"],
    ["colons", ":"],
    ["semicolons", ";"],
    ["padded commas", " , "],
    ["padded slashes", " / "],
  ])("masks card and SSN groupings split by %s", (_label, separator) => {
    const card = ["4111", "1111", "1111", "1111"].join(separator);
    const ssn = ["123", "45", "6789"].join(separator);
    expect(scrubText(`card ${card} here`, false)).toBe("card [card] here");
    expect(scrubText(`ssn ${ssn} here`, false)).toBe("ssn [ssn] here");
  });

  test("masks a card with a dotted prefix and a padded final separator", () => {
    expect(scrubText("card 4111.1111.1111 - 1111 here", false)).toBe("card [card] here");
    expect(scrubText("card 4111.1111.1111 here", false)).toBe("card [card] here");
  });

  test.each([
    "2125550102    123 Mock Street",
    "212-555-0102    415-555-0101",
    "4111 - 1111 - 1111 - 1111    123 - 45 - 6789",
  ])("a card match cannot expose part of another field in %s", row => {
    const message = `before ${row} after`;
    expect(scrubText(message, false)).toMatch(/^before (?:\[(?:address|card|phone|ssn)\]\s*)+after$/);
    expect(scrubText(message, true)).toBe(message);
  });

  test("leaves ordinary prose and short ranges alone", () => {
    expect(scrubText("order 123 - 45 items, range 100 - 200", false))
      .toBe("order 123 - 45 items, range 100 - 200");
    expect(scrubText("version 1.2.3 shipped on 2026.12.11", false))
      .toBe("version 1.2.3 shipped on 2026.12.11");
  });
});
