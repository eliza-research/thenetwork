import { describe, expect, test } from "vitest";
import { sanitizeCleanRoomOutcomes } from "../src/trajectory/exporter.ts";

describe("clean-room export function/tool/message spellings", () => {
  test("functionCall, toolCall, chatMessage, smsBody and textBody nested under runLog are stripped", () => {
    const result = sanitizeCleanRoomOutcomes({
      runLog: { functionCall: "a", toolCall: "b", chatMessage: "c", smsBody: "d", textBody: "e", function_call: "f", ok: 1 },
    });
    expect(result.outcomes).toEqual({ runLog: { ok: 1 } });
    expect(result.strippedCotKeys).toEqual(
      expect.arrayContaining(["functionCall", "toolCall", "chatMessage", "smsBody", "textBody", "function_call"]),
    );
  });
});
