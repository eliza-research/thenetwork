import { describe, expect, test } from "vitest";
import { isAgentSurface, isAssistant, isLocalAgentSurface } from "../src/types.ts";

describe("notify-types-assistant-normalise", () => {
  test("notify-types-assistant-normalise", () => {
    expect(isAssistant(" Claude " as never)).toBe(true); expect(isLocalAgentSurface("LOCAL_AGENT" as never)).toBe(true); expect(isAgentSurface(" Grok " as never)).toBe(true);
    expect(isAssistant("sms")).toBe(false); expect(isAssistant("claude")).toBe(true);
  });
});
