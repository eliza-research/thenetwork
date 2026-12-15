import { describe, expect, test } from "vitest";
import { stripInlineContacts } from "../src/external-recs/types.ts";

describe("plat-strip-handle-hyphen", () => {
  test("plat-strip-handle-hyphen", () => {
    expect(stripInlineContacts("message @mary-jane for details")).toBe("message for details");
    expect(stripInlineContacts("message @mary_jane for details")).toBe("message for details");
    expect(stripInlineContacts("meet at the park")).toBe("meet at the park");
  });
});
