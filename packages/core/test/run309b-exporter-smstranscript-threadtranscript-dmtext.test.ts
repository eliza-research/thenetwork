import { describe, expect, test } from "vitest";
import { sanitizeCleanRoomOutcomes } from "../src/trajectory/exporter.ts";

describe("clean-room smsTranscript/threadTranscript/dmText spellings", () => {
  test("cannot be mutated through the export", () => {
    const result = sanitizeCleanRoomOutcomes({
      runLog: { smsTranscript: "secret sms", thread_transcript: "secret thread", dmText: "secret dm", steps: 3 },
    });
    expect(JSON.stringify(result.outcomes)).not.toContain("secret");
    expect(result.strippedCotKeys).toEqual(expect.arrayContaining(["smsTranscript", "thread_transcript", "dmText"]));
  });
});
