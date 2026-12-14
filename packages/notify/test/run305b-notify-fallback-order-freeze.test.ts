import { describe, expect, test } from "vitest";
import { DEFAULT_CHANNEL_FALLBACK_ORDER } from "../src/wiring.ts";

describe("default channel fallback order", () => {
  test("cannot be mutated through the export", () => {
    expect(DEFAULT_CHANNEL_FALLBACK_ORDER[0]).toBe("imessage");
    expect(Object.isFrozen(DEFAULT_CHANNEL_FALLBACK_ORDER)).toBe(true);
    expect(() => (DEFAULT_CHANNEL_FALLBACK_ORDER as string[]).reverse()).toThrow(TypeError);
  });
});
