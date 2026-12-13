import { describe, expect, test } from "vitest";
import { sanitizeCleanRoomOutcomes } from "../src/trajectory/exporter.ts";

describe("clean-room export developer/tool spellings", () => {
  test("developerPrompt, toolResult, toolOutput and messageBody nested under runLog are stripped", () => {
    const result = sanitizeCleanRoomOutcomes({
      runLog: { developerPrompt: "dev", toolResult: "res", toolOutput: "out", messageBody: "dm", developer_prompt: "d2", ok: 1 },
    });
    expect(result.outcomes).toEqual({ runLog: { ok: 1 } });
    expect(result.strippedCotKeys).toEqual(
      expect.arrayContaining(["developerPrompt", "toolResult", "toolOutput", "messageBody", "developer_prompt"]),
    );
  });
});
