import { describe, expect, test } from "vitest";
import { buttonPageButtons } from "../src/links.ts";
describe("button page buttons", () => {
  test("a repeated assistant appears once", () => {
    const buttons = buttonPageButtons("T-234567", ["claude", "claude", "chatgpt"]);
    expect(buttons.map((b) => b.label)).toEqual(["Open in Claude", "Open in ChatGPT"]);
  });
});
