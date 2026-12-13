import { describe, expect, test } from "vitest";
import { ASSISTANT_LABEL, UPDATE_HANDOFF_ASSISTANTS, buttonPageButtons } from "../src/links.ts";

describe("assistant labels and handoff list are frozen", () => {
  test("rewriting the exports does not change button copy or the handoff set", () => {
    expect(Object.isFrozen(ASSISTANT_LABEL)).toBe(true);
    expect(Object.isFrozen(UPDATE_HANDOFF_ASSISTANTS)).toBe(true);
    expect(() => { (ASSISTANT_LABEL as Record<string, string>).chatgpt = "EvilGPT"; }).toThrow();
    expect(() => { (UPDATE_HANDOFF_ASSISTANTS as string[]).push("grok"); }).toThrow();
    expect(ASSISTANT_LABEL.chatgpt).toBe("ChatGPT");
    const buttons = buttonPageButtons("T-ABCDEF", ["chatgpt"]);
    expect(buttons[0]?.label).toBe("Open in ChatGPT");
  });
});
