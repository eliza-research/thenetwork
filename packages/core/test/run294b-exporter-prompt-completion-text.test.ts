import { describe, expect, test } from "vitest";
import { sanitizeCleanRoomOutcomes } from "../src/trajectory/exporter.ts";

describe("clean-room export prompt/completion text keys", () => {
  test("promptText and completionText nested under runLog are stripped", () => {
    const result = sanitizeCleanRoomOutcomes({
      runLog: { promptText: "raw prompt", completionText: "raw completion", prompt_text: "p", completion_text: "c", ok: 1 },
    });
    expect(result.outcomes).toEqual({ runLog: { ok: 1 } });
    expect(result.strippedCotKeys).toEqual(expect.arrayContaining(["promptText", "completionText", "prompt_text", "completion_text"]));
  });
});
