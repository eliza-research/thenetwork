import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

const envelope = (type: string, data: Record<string, unknown>) => JSON.stringify({ id: "evt_1", type, created_at: 1_700_000_000_000, data });

describe("parseBlooioWebhook type separators", () => {
  test("underscore and hyphen spellings read as the dotted type", () => {
    const msg = parseBlooioWebhook(envelope("message_received", { message_id: "m1", sender: "+14155550132", text: "hi" }), 1_700_000_000_000);
    expect(msg.kind).toBe("message");
    const status = parseBlooioWebhook(envelope("message-delivered", { message_id: "m1" }), 1_700_000_000_000);
    expect(status).toMatchObject({ kind: "status", status: "delivered" });
    const typing = parseBlooioWebhook(envelope("typing_started", { sender: "+14155550132", chat_id: "c1" }), 1_700_000_000_000);
    expect(typing).toMatchObject({ kind: "typing", state: "started" });
    const legacy = parseBlooioWebhook(JSON.stringify({ event: "message_received", message_id: "m2", external_id: "+14155550132", text: "hi" }), 1_700_000_000_000);
    expect(legacy.kind).toBe("message");
  });

  test("the dotted spelling and unknown types keep their reading", () => {
    const msg = parseBlooioWebhook(envelope("message.received", { message_id: "m1", sender: "+14155550132", text: "hi" }), 1_700_000_000_000);
    expect(msg.kind).toBe("message");
    const unknown = parseBlooioWebhook(envelope("message_reacted", { message_id: "m1" }), 1_700_000_000_000);
    expect(unknown).toMatchObject({ kind: "ignored", type: "message.reacted" });
  });
});
