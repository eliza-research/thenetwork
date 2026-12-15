import { describe, expect, test } from "vitest";
import { buttonPageButtons } from "../src/links.ts";

describe("notify-buttonbuttons-assistant-case", () => {
  test("notify-buttonbuttons-assistant-case", () => {
    const buttons = buttonPageButtons("T-7F3K9Q", [" Claude "] as never); expect(buttons).toHaveLength(1); expect(buttons[0]!.label).toBe("Open in Claude"); expect(buttons[0]!.href).toContain("claude.ai");
    expect(buttonPageButtons("T-7F3K9Q", ["grok"])[0]!.label).toBe("Open in Grok");
    const mixed = buttonPageButtons("T-7F3K9Q", [" Claude ", "bogus"] as never); expect(mixed).toHaveLength(1); expect(mixed[0]!.label).toBe("Open in Claude");
  });
});
