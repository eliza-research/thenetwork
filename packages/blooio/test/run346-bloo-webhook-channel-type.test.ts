import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-channel-type", () => {
  test("bloo-webhook-channel-type", () => {
    const body = (ct: string) => JSON.stringify({ id: "e1", type: "message.received", created_at: 1000, data: { message_id: "m1", sender: "+15551234567", text: "hi", channel_type: ct } });
    expect(parseBlooioWebhook(body("whatsapp"), 2000)).toMatchObject({ kind: "message", channel: "whatsapp" });
    expect(parseBlooioWebhook(body("Telegram"), 2000)).toMatchObject({ channel: "telegram" });
    expect(parseBlooioWebhook(body("carrier_pigeon"), 2000)).toMatchObject({ channel: "blooio" });
    expect(parseBlooioWebhook(body("sim"), 2000)).toMatchObject({ channel: "sim" });
    expect(parseBlooioWebhook(body("MCP"), 2000)).toMatchObject({ channel: "mcp" });
  });
});
