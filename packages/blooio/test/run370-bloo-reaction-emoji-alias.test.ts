import { describe, expect, test } from "vitest";
import { parseBlooioWebhook, verifyBlooioSignature, signBlooioPayload } from "../src/blooio/webhook.ts";

describe("bloo-reaction-emoji-alias", () => {
  test("bloo-reaction-emoji-alias", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.reaction", data: { sender: "+12125550101", chat_id: "chat9", emoji: "heart", message_id: "m1" } }), 1760000000000);
    expect(ev.kind).toBe("reaction");
    if (ev.kind === "reaction") expect(ev.reaction).toBe("heart");
  });
});
