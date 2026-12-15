import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-reaction-from-number", () => {
  test("bloo-reaction-from-number", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.reaction", data: { from_number: "+12125550101", chat_id: "chat9", reaction: "heart", target_message_id: "m1" } }), 1760000000000);
    expect(ev.kind).toBe("reaction");
    if (ev.kind === "reaction") expect(ev.from).toBe("+12125550101");
  });
});
