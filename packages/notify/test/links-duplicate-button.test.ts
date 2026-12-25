import { describe, expect, test } from "vitest";
import { buttonPageButtons } from "../src/links.ts";

describe("buttonPageButtons", () => {
  test("a duplicated assistant shows one button, in first-listed order", () => {
    const buttons = buttonPageButtons("T-234567", ["claude", "chatgpt", "claude"], "+18085550101");
    expect(buttons.map(b => b.label)).toEqual(["Open in Claude", "Open in ChatGPT", "Reply by text"]);
    expect(new Set(buttons.map(b => b.href)).size).toBe(buttons.length);
  });
});
