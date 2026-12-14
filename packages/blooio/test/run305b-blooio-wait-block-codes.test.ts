import { describe, expect, test } from "vitest";
import { CONVERSATION_WAIT_CODES, NUMBER_BLOCK_CODES } from "../src/blooio/client.ts";

describe("blooio wait/block codes", () => {
  test("cannot be mutated through the export", () => {
    expect(CONVERSATION_WAIT_CODES.has("conversation_awaiting_reply")).toBe(true);
    expect(NUMBER_BLOCK_CODES.has("safety_reply_only")).toBe(true);
    expect(() => (CONVERSATION_WAIT_CODES as Set<string>).add("x")).toThrow(TypeError);
    expect(() => (NUMBER_BLOCK_CODES as Set<string>).delete("safety_reply_only")).toThrow(TypeError);
    expect(() => (NUMBER_BLOCK_CODES as Set<string>).clear()).toThrow(TypeError);
  });
});
