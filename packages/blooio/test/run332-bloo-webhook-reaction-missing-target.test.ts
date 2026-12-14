import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-reaction-missing-target", () => {
  test("bloo-webhook-reaction-missing-target", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.reaction", created_at: 1760000000000, data: { sender: "+12125550101", reaction: "love" } }), 1760000000000); expect(ev.kind).toBe("ignored");
    const ev2 = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.reaction", created_at: 1760000000000, data: { sender: "+12125550101", reaction: "love", target_message_id: "m1" } }), 1760000000000); expect(ev2.kind).toBe("reaction");
  });
});
