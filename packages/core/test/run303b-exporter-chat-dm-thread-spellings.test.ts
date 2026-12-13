import { describe, expect, test } from "vitest";
import { sanitizeCleanRoomOutcomes } from "../src/trajectory/exporter.ts";

describe("clean-room chat/dm/thread spellings", () => {
  test("chatContent, dmTranscript and threadBody nested under runLog are stripped", () => {
    const result = sanitizeCleanRoomOutcomes({
      runLog: { chatContent: "secret chat", dm_transcript: "secret dm", threadBody: "secret thread", steps: 3 },
    });
    expect(JSON.stringify(result.outcomes)).not.toContain("secret");
    expect(result.strippedCotKeys).toEqual(expect.arrayContaining(["chatContent", "dm_transcript", "threadBody"]));
  });
});
