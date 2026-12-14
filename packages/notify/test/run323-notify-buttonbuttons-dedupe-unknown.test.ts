import { describe, expect, test } from "vitest";
import { buttonPageButtons } from "../src/links.ts";

describe("notify-buttonbuttons-dedupe-unknown", () => {
  test("notify-buttonbuttons-dedupe-unknown", () => {
    const buttons = buttonPageButtons("T-ABC234", ["claude", "claude", "constructor"] as never);
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.label).toBe("Open in Claude");
    expect(buttonPageButtons("T-ABC234", ["chatgpt", "grok"])).toHaveLength(2);
  });
});
