import { describe, expect, test } from "vitest";
import { sanitizeCleanRoomOutcomes } from "../src/trajectory/exporter.ts";

describe("clean-room export compound keys", () => {
  test("rawChatLog, reasoningText and dmText nested under runLog are stripped", () => {
    const result = sanitizeCleanRoomOutcomes({
      runLog: { rawChatLog: "private chat", reasoningText: "cot", dmText: "dm", chatLog: "log", ok: 1 },
    });
    expect(result.outcomes).toEqual({ runLog: { ok: 1 } });
    expect(result.strippedCotKeys).toEqual(expect.arrayContaining(["rawChatLog", "reasoningText", "dmText", "chatLog"]));
  });
});
