import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-reaction-direction-sent", () => {
  test("bloo-reaction-direction-sent", () => {
    const ev = (direction: string) => parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.reaction", created_at: 1700000000000, data: { sender: "+15551234567", chat_id: "c1", reaction: "heart", target_message_id: "m1", direction } }), 1700000000000);
    expect(ev("sent").kind).toBe("ignored");
    expect(ev("inbound").kind).toBe("reaction");
  });
});
