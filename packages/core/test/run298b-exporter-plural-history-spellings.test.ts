import { describe, expect, test } from "vitest";
import { sanitizeCleanRoomOutcomes } from "../src/trajectory/exporter.ts";

describe("clean-room export plural/history spellings", () => {
  test("toolCalls, functionCalls, conversationLog, transcriptText and chatHistory nested under runLog are stripped", () => {
    const result = sanitizeCleanRoomOutcomes({
      runLog: { toolCalls: "a", functionCalls: "b", conversationLog: "c", transcriptText: "d", chatHistory: "e", tool_calls: "f", ok: 1 },
    });
    expect(result.outcomes).toEqual({ runLog: { ok: 1 } });
    expect(result.strippedCotKeys).toEqual(
      expect.arrayContaining(["toolCalls", "functionCalls", "conversationLog", "transcriptText", "chatHistory", "tool_calls"]),
    );
  });
});
