import { describe, expect, test } from "vitest";
import { sanitizeCleanRoomOutcomes } from "../src/trajectory/exporter.ts";

describe("clean-room chatBody/dmMessages/threadContent spellings", () => {
  test("cannot be mutated through the export", () => {
    const result = sanitizeCleanRoomOutcomes({
      runLog: { chatBody: "secret chat", dm_messages: "secret dm", threadContent: "secret thread", steps: 3 },
    });
    expect(JSON.stringify(result.outcomes)).not.toContain("secret");
    expect(result.strippedCotKeys).toEqual(expect.arrayContaining(["chatBody", "dm_messages", "threadContent"]));
  });
});
