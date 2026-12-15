import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-safety-reasons-array", () => {
  test("bloo-safety-reasons-array", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "safety.state_changed", created_at: 1000, data: { action: "paused", reasons: ["spam_reports", "new_conversations"] } }), 2000);
    expect(ev.kind).toBe("safety");
    expect((ev as { reasons?: unknown }).reasons).toEqual({ reasons: ["spam_reports", "new_conversations"] });
  });
});
