import { describe, expect, it } from "vitest";
import { buttonPageButtons } from "../src/links.ts";

describe("buttonPageButtons", () => {
  it("shows each assistant once even when listed twice", () => {
    const buttons = buttonPageButtons("T-ABCDEF", ["claude", "claude", "chatgpt", "claude"]);
    expect(buttons.map((b) => b.label)).toEqual(["Open in Claude", "Open in ChatGPT"]);
  });
});
