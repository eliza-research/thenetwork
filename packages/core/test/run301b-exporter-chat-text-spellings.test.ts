import { describe, expect, test } from "vitest";
import { sanitizeCleanRoomOutcomes } from "../src/trajectory/exporter.ts";

describe("clean-room chat text spellings", () => {
  test("chatText, messageContent and conversationBody nested under runLog are stripped", () => {
    const result = sanitizeCleanRoomOutcomes({
      runLog: {
        chatText: "secret chat",
        message_content: "secret content",
        conversationBody: "secret conversation",
        steps: 3,
      },
    });
    expect(JSON.stringify(result.outcomes)).not.toContain("secret");
    expect(result.strippedCotKeys).toEqual(expect.arrayContaining(["chatText", "message_content", "conversationBody"]));
  });
});
