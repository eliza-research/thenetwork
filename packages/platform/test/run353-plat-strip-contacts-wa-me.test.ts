import { describe, expect, test } from "vitest";
import { stripInlineContacts } from "../src/external-recs/types.ts";

describe("plat-strip-contacts-wa-me", () => {
  test("plat-strip-contacts-wa-me", () => {
    expect(stripInlineContacts("message me at wa.me/12125550101 today")).toBe("message me at today");
    expect(stripInlineContacts("find me on t.me/ana today")).toBe("find me on today");
    expect(stripInlineContacts("coffee on Tuesday")).toBe("coffee on Tuesday");
  });
});
