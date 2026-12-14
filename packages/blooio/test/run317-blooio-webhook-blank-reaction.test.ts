import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("blooio-webhook-blank-reaction", () => {
  test("blooio-webhook-blank-reaction", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.reaction", data: { sender: "+12125550101", chat_id: "c1", reaction: "  " } }), 1000);
    expect(ev.kind).toBe("ignored");
  });
});
