import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-reaction-emoji-alias", () => {
  test("bloo-webhook-reaction-emoji-alias", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.reaction", data: { sender: "+12125550101", emoji: "heart", target_message_id: "m1" } }), 1760000000000);
    expect(ev.kind).toBe("reaction");
    if (ev.kind === "reaction") expect(ev.reaction).toBe("heart");
    const fromOnly = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.reaction", data: { from: "+12125550101", emoji: "heart", target_message_id: "m1" } }), 1760000000000);
    expect(fromOnly.kind).toBe("reaction");
    if (fromOnly.kind === "reaction") expect(fromOnly.from).toBe("+12125550101");
  });
});
