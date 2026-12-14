import { describe, expect, test } from "vitest";
import { sanitizeCleanRoomOutcomes } from "../src/trajectory/exporter.ts";

describe("clean-room smsLog/conversationTranscript/threadLog spellings", () => {
  test("cannot be mutated through the export", () => {
    const result = sanitizeCleanRoomOutcomes({
      runLog: { smsLog: "secret sms", conversation_transcript: "secret conversation", threadLog: "secret thread", steps: 3 },
    });
    expect(JSON.stringify(result.outcomes)).not.toContain("secret");
    expect(result.strippedCotKeys).toEqual(expect.arrayContaining(["smsLog", "conversation_transcript", "threadLog"]));
  });
});
