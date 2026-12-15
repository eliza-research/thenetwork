import { describe, expect, test } from "vitest";
import { stripInlineContacts } from "../src/external-recs/types.ts";

describe("plat-strip-bare-shortlink", () => {
  test("plat-strip-bare-shortlink", () => {
    expect(stripInlineContacts("join discord.gg/abc123 today")).toBe("join today");
    expect(stripInlineContacts("see bit.ly/xyz for details")).toBe("see for details");
    expect(stripInlineContacts("a quiet cafe")).toBe("a quiet cafe");
  });
});
