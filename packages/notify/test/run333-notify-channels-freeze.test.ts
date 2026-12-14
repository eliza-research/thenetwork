import { describe, expect, test } from "vitest";
import { CHANNELS } from "../src/types.ts";

describe("notify-channels-freeze", () => {
  test("notify-channels-freeze", () => {
    expect(Object.isFrozen(CHANNELS)).toBe(true); expect(() => (CHANNELS as string[]).push("bogus")).toThrow(); expect(CHANNELS.length).toBe(6);
    expect(CHANNELS).toContain("imessage"); expect(CHANNELS).toContain("mcp");
  });
});
