import { describe, expect, test } from "vitest";
import { sanitizeCleanRoomOutcomes } from "../src/trajectory/exporter.ts";

describe("clean-room chatLog/messageTranscript/chatTranscript spellings", () => {
  test("cannot be mutated through the export", () => {
    const result = sanitizeCleanRoomOutcomes({
      runLog: { chatLog: "secret chat", message_transcript: "secret message", chatTranscript: "secret transcript", steps: 3 },
    });
    expect(JSON.stringify(result.outcomes)).not.toContain("secret");
    expect(result.strippedCotKeys).toEqual(expect.arrayContaining(["chatLog", "message_transcript", "chatTranscript"]));
  });
});
