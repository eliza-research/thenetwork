import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-reaction-outgoing", () => {
  test("bloo-reaction-outgoing", () => {
    const ev = (direction: string) => parseBlooioWebhook(JSON.stringify({ type: "message.reaction", data: { sender: "+15551234567", reaction: "like", target_message_id: "m1", direction } }), 1000);
    expect(ev("outgoing").kind).toBe("ignored"); expect(ev("outbound").kind).toBe("ignored"); expect(ev("inbound").kind).toBe("reaction");
  });
});
