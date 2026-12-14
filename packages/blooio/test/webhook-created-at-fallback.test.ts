import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

const NOW_MS = 1_760_000_000_000;

function receivedAt(createdAt: unknown): number | undefined {
  const event = parseBlooioWebhook(JSON.stringify({
    id: "evt_1",
    type: "message.received",
    created_at: createdAt,
    data: { message_id: "msg_1", sender: "+12125550101", text: "hello" },
  }), NOW_MS);
  return event.kind === "message" ? event.receivedAt : undefined;
}

describe("parseBlooioWebhook created_at fallback", () => {
  test("zero and negative timestamps fall back to receipt time", () => {
    expect(receivedAt(0)).toBe(NOW_MS);
    expect(receivedAt(-5)).toBe(NOW_MS);
    expect(receivedAt(undefined)).toBe(NOW_MS);
  });

  test("real timestamps are unchanged", () => {
    expect(receivedAt(1_760_000_000)).toBe(1_760_000_000_000);
    expect(receivedAt(NOW_MS)).toBe(NOW_MS);
  });
});
