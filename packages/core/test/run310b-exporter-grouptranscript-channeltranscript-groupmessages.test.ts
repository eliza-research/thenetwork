import { describe, expect, test } from "vitest";
import { sanitizeCleanRoomOutcomes } from "../src/trajectory/exporter.ts";

describe("clean-room groupTranscript/channelTranscript/groupMessages spellings", () => {
  test("cannot be mutated through the export", () => {
    const result = sanitizeCleanRoomOutcomes({
      runLog: { groupTranscript: "secret group", channel_transcript: "secret channel", groupMessages: "secret msgs", steps: 3 },
    });
    expect(JSON.stringify(result.outcomes)).not.toContain("secret");
    expect(result.strippedCotKeys).toEqual(expect.arrayContaining(["groupTranscript", "channel_transcript", "groupMessages"]));
  });
});
