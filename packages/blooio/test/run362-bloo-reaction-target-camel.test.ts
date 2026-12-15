import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-reaction-target-camel", () => {
  test("bloo-reaction-target-camel", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.reaction", data: { sender: "+12125550101", chat_id: "chat9", reaction: "heart", targetMessageId: "m1" } }), 1760000000000);
    expect(ev.kind).toBe("reaction");
    if (ev.kind === "reaction") expect(ev.targetMessageId).toBe("m1");
  });
});
