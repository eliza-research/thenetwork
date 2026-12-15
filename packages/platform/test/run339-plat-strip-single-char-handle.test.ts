import { describe, expect, test } from "vitest";
import { stripInlineContacts } from "../src/external-recs/types.ts";

describe("plat-strip-single-char-handle", () => {
  test("plat-strip-single-char-handle", () => {
    expect(stripInlineContacts("message @a for details")).toBe("message for details");
    expect(stripInlineContacts("message @maya for details")).toBe("message for details");
    expect(stripInlineContacts("meet at 5")).toBe("meet at 5");
    expect(stripInlineContacts("message @" + "a".repeat(31) + " for details")).toBe("message for details"); expect(stripInlineContacts("message @a-b for details")).toBe("message for details");
  });
});
