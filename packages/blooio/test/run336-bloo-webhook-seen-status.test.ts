import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-seen-status", () => {
  test("bloo-webhook-seen-status", () => {
    const modern = parseBlooioWebhook(JSON.stringify({ type: "message.seen", data: { message_id: "m1" } }), 1000);
    expect(modern).toMatchObject({ kind: "status", status: "read", providerMessageId: "m1" });
    const legacy = parseBlooioWebhook(JSON.stringify({ event: "message.seen", message_id: "m2" }), 1000); expect(legacy).toMatchObject({ kind: "status", status: "read" });
  });
});
