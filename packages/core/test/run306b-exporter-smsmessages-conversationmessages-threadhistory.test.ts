import { describe, expect, test } from "vitest";
import { sanitizeCleanRoomOutcomes } from "../src/trajectory/exporter.ts";

describe("clean-room smsMessages/conversationMessages/threadHistory spellings", () => {
  test("cannot be mutated through the export", () => {
    const result = sanitizeCleanRoomOutcomes({
      runLog: { smsMessages: "secret sms", conversation_messages: "secret conversation", threadHistory: "secret thread", steps: 3 },
    });
    expect(JSON.stringify(result.outcomes)).not.toContain("secret");
    expect(result.strippedCotKeys).toEqual(expect.arrayContaining(["smsMessages", "conversation_messages", "threadHistory"]));
  });
});
