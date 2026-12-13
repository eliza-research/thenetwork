import { describe, expect, test } from "vitest";
import { sanitizeCleanRoomOutcomes } from "../src/trajectory/exporter.ts";

describe("clean-room history spellings", () => {
  test("messageHistory, conversationHistory, rawTranscript and dmLog nested under runLog are stripped", () => {
    const result = sanitizeCleanRoomOutcomes({
      runLog: {
        messageHistory: "secret history",
        conversation_history: "secret conversation",
        rawTranscript: "secret transcript",
        dm_log: "secret dm",
        steps: 3,
      },
    });
    expect(JSON.stringify(result.outcomes)).not.toContain("secret");
    expect(result.strippedCotKeys).toEqual(expect.arrayContaining(["messageHistory", "conversation_history", "rawTranscript", "dm_log"]));
  });
});
