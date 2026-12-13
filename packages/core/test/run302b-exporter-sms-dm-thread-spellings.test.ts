import { describe, expect, test } from "vitest";
import { sanitizeCleanRoomOutcomes } from "../src/trajectory/exporter.ts";

describe("clean-room sms/dm/thread spellings", () => {
  test("smsText, dmContent and threadText nested under runLog are stripped", () => {
    const result = sanitizeCleanRoomOutcomes({
      runLog: { smsText: "secret sms", dm_content: "secret dm", threadText: "secret thread", steps: 3 },
    });
    expect(JSON.stringify(result.outcomes)).not.toContain("secret");
    expect(result.strippedCotKeys).toEqual(expect.arrayContaining(["smsText", "dm_content", "threadText"]));
  });
});
