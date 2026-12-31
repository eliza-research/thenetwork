import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

const NOW_MS = 1_760_000_000_000;

function receivedAt(createdAt: number): number | undefined {
  const event = parseBlooioWebhook(JSON.stringify({
    id: "evt_1",
    type: "message.received",
    created_at: createdAt,
    data: { message_id: "msg_1", sender: "+12125550101", text: "hello" },
  }), NOW_MS);
  return event.kind === "message" ? event.receivedAt : undefined;
}

describe("parseBlooioWebhook future timestamps", () => {
  test("a far-future created_at falls back to receipt time", () => {
    expect(receivedAt(NOW_MS + 86_400_000)).toBe(NOW_MS);
    expect(receivedAt((NOW_MS / 1000 + 86_400) * 1)).toBe(NOW_MS);
  });

  test("small clock skew and real timestamps are unchanged", () => {
    expect(receivedAt(NOW_MS + 60_000)).toBe(NOW_MS + 60_000);
    expect(receivedAt(NOW_MS)).toBe(NOW_MS);
    expect(receivedAt(NOW_MS - 60_000)).toBe(NOW_MS - 60_000);
  });
});
