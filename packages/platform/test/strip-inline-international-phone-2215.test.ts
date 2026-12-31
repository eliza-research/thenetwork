import { describe, expect, test } from "vitest";
import { stripInlineContacts } from "../src/external-recs/types.ts";

describe("stripInlineContacts international phone numbers", () => {
  test("a non-US number with its country code is stripped", () => {
    expect(stripInlineContacts("Call +44 20 7946 0958 or +33 1 42 68 53 00 today")).toBe("Call or today");
  });

  test("US numbers are still stripped and plain text is untouched", () => {
    expect(stripInlineContacts("Call (212) 555-0102 today")).toBe("Call today");
    expect(stripInlineContacts("C++17 released, 2 + 3 = 5")).toBe("C++17 released, 2 + 3 = 5");
  });
});
