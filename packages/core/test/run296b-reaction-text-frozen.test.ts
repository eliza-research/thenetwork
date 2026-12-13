import { describe, expect, test } from "vitest";
import { REACTION_TEXT } from "../src/network.ts";

describe("tapback reaction text is frozen", () => {
  test("rewriting the export does not change delivered tapback text", () => {
    expect(Object.isFrozen(REACTION_TEXT)).toBe(true);
    expect(() => { (REACTION_TEXT as Record<string, string>).love = "spam"; }).toThrow();
    expect(REACTION_TEXT.love).toBe("❤️");
    expect(REACTION_TEXT.like).toBe("👍");
  });
});
