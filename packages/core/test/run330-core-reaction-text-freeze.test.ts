import { describe, expect, test } from "vitest";
import { REACTION_TEXT } from "../src/network.ts";

describe("core-reaction-text-freeze", () => {
  test("core-reaction-text-freeze", () => {
    expect(Object.isFrozen(REACTION_TEXT)).toBe(true); expect(() => { (REACTION_TEXT as Record<string, string>).love = "x"; }).toThrow();
    expect(REACTION_TEXT).toEqual({ love: "❤️", like: "👍" });
  });
});
