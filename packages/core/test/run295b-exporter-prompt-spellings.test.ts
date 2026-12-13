import { describe, expect, test } from "vitest";
import { sanitizeCleanRoomOutcomes } from "../src/trajectory/exporter.ts";

describe("clean-room export prompt spellings", () => {
  test("systemPrompt, userPrompt and assistantText nested under runLog are stripped", () => {
    const result = sanitizeCleanRoomOutcomes({
      runLog: { systemPrompt: "sys", userPrompt: "usr", assistantText: "asst", system_prompt: "s2", ok: 1 },
    });
    expect(result.outcomes).toEqual({ runLog: { ok: 1 } });
    expect(result.strippedCotKeys).toEqual(
      expect.arrayContaining(["systemPrompt", "userPrompt", "assistantText", "system_prompt"]),
    );
  });
});
