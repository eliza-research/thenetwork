import { describe, expect, test } from "vitest";
import { sanitizeCleanRoomOutcomes } from "../src/trajectory/exporter.ts";

describe("clean-room dm history spellings", () => {
  test("dmHistory, messageLog and conversationText nested under runLog are stripped", () => {
    const result = sanitizeCleanRoomOutcomes({
      runLog: {
        dmHistory: "secret dm",
        message_log: "secret log",
        conversationText: "secret conversation",
        steps: 3,
      },
    });
    expect(JSON.stringify(result.outcomes)).not.toContain("secret");
    expect(result.strippedCotKeys).toEqual(expect.arrayContaining(["dmHistory", "message_log", "conversationText"]));
  });
});
