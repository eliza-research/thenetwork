import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-typing-chat-guid", () => {
  test("bloo-typing-chat-guid", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "typing.started", data: { sender: "+12125550101", chat_guid: "guid9" } }), 1760000000000);
    expect(ev.kind).toBe("typing");
    if (ev.kind === "typing") expect(ev.chatId).toBe("guid9");
  });
});
