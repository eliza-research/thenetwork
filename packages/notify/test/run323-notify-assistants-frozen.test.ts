import { describe, expect, test } from "vitest";
import { ASSISTANTS, isAssistant } from "../src/types.ts";

describe("notify-assistants-frozen", () => {
  test("notify-assistants-frozen", () => {
    expect(Object.isFrozen(ASSISTANTS)).toBe(true);
    expect(() => (ASSISTANTS as string[]).push("pager")).toThrow(TypeError);
    expect(isAssistant("pager" as never)).toBe(false);
    expect(isAssistant("claude")).toBe(true);
  });
});
