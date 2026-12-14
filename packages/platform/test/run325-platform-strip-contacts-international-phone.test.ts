import { describe, expect, test } from "vitest";
import { stripInlineContacts } from "../src/external-recs/types.ts";

describe("platform-strip-contacts-international-phone", () => {
  test("platform-strip-contacts-international-phone", () => {
    expect(stripInlineContacts("Call +44 20 7946 0958 to book")).not.toContain("7946"); expect(stripInlineContacts("WhatsApp +91 98765 43210 please")).not.toContain("98765");
    expect(stripInlineContacts("Chess club meets Tuesdays")).toBe("Chess club meets Tuesdays"); expect(stripInlineContacts("Call 212-555-0147")).not.toContain("555");
  });
});
