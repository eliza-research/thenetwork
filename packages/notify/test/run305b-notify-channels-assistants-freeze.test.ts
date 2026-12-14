import { describe, expect, test } from "vitest";
import { ASSISTANTS, CHANNELS } from "../src/types.ts";

describe("notify channels/assistants", () => {
  test("cannot be mutated through the export", () => {
    expect(CHANNELS).toContain("imessage");
    expect(ASSISTANTS).toContain("claude");
    expect(Object.isFrozen(CHANNELS)).toBe(true);
    expect(Object.isFrozen(ASSISTANTS)).toBe(true);
    expect(() => (CHANNELS as string[]).push("x")).toThrow(TypeError);
    expect(() => (ASSISTANTS as string[]).splice(0, 1)).toThrow(TypeError);
  });
});
