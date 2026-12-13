import { describe, expect, test } from "vitest";
import { sanitizeCleanRoomOutcomes } from "../src/trajectory/exporter.ts";

describe("clean-room CoT key separators", () => {
  test("hyphenated variants nested under runLog are stripped", () => {
    const result = sanitizeCleanRoomOutcomes({
      runLog: {
        "chain-of-thought": "secret reasoning",
        "raw-chat": "secret chat",
        "dm-body": "secret dm",
        steps: 3,
      },
    });
    expect(JSON.stringify(result.outcomes)).not.toContain("secret");
    expect(result.strippedCotKeys).toEqual(expect.arrayContaining(["chain-of-thought", "raw-chat", "dm-body"]));
  });
});
