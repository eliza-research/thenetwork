import { describe, expect, test } from "vitest";
import { parseBlooioWebhook, verifyBlooioSignature, signBlooioPayload } from "../src/blooio/webhook.ts";

describe("bloo-typing-chatid-camel", () => {
  test("bloo-typing-chatid-camel", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "typing.started", data: { sender: "+12125550101", chatId: "chat9" } }), 1760000000000);
    expect(ev.kind).toBe("typing");
    if (ev.kind === "typing") expect(ev.chatId).toBe("chat9");
  });
});
