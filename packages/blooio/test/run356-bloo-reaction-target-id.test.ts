import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-reaction-target-id", () => {
  test("bloo-reaction-target-id", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.reaction", data: { sender: "+12125550101", chat_id: "chat9", reaction: "heart", target_id: "m1" } }), 1760000000000);
    expect(ev.kind).toBe("reaction");
    if (ev.kind === "reaction") expect(ev.targetMessageId).toBe("m1");
    const reactedTo = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "message.reaction", data: { sender: "+12125550101", chat_id: "chat9", reaction: "heart", reacted_to_message_id: "m2" } }), 1760000000000);
    expect(reactedTo.kind).toBe("reaction");
    if (reactedTo.kind === "reaction") expect(reactedTo.targetMessageId).toBe("m2");
    const precedence = parseBlooioWebhook(JSON.stringify({ id: "e3", type: "message.reaction", data: { sender: "+12125550101", chat_id: "chat9", reaction: "heart", target_id: "m3", message_id: "m4" } }), 1760000000000);
    expect(precedence.kind).toBe("reaction");
    if (precedence.kind === "reaction") expect(precedence.targetMessageId).toBe("m3");
  });
});
