import { describe, expect, it } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";
describe("parseBlooioWebhook timestamps", () => {
  it("a zero or negative created_at falls back to receipt time", () => {
    const now = 1_700_000_000_000;
    for (const created_at of [0, -5]) {
      const ev = parseBlooioWebhook(JSON.stringify({
        id: "evt1", type: "message.received", created_at,
        data: { message_id: "m1", sender: "+15551234567", text: "hi" },
      }), now);
      expect(ev.kind).toBe("message");
      if (ev.kind === "message") expect(ev.receivedAt).toBe(now);
    }
  });
});
