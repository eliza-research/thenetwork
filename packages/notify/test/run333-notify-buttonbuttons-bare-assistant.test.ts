import { describe, expect, test } from "vitest";
import { buttonPageButtons } from "../src/links.ts";

describe("notify-buttonbuttons-bare-assistant", () => {
  test("notify-buttonbuttons-bare-assistant", () => {
    const buttons = buttonPageButtons("T-234567", "claude" as never); expect(buttons.length).toBe(1); expect(buttons[0]?.label).toBe("Open in Claude");
    expect(buttonPageButtons("T-234567", ["chatgpt", "grok"]).length).toBe(2);
  });
});
