import { describe, expect, test } from "vitest";
import { ASSISTANT_LABEL } from "../src/links.ts";

describe("notify-assistant-label-freeze", () => {
  test("notify-assistant-label-freeze", () => {
    expect(() => { (ASSISTANT_LABEL as Record<string, string>).claude = "Evil"; }).toThrow(); expect(ASSISTANT_LABEL.claude).toBe("Claude"); expect(Object.isFrozen(ASSISTANT_LABEL)).toBe(true);
    expect(ASSISTANT_LABEL.chatgpt).toBe("ChatGPT"); expect(ASSISTANT_LABEL.grok).toBe("Grok");
  });
});
