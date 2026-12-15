import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-webhook-type-underscore", () => {
  test("bloo-webhook-type-underscore", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message_received", data: { message_id: "m1", sender: "+12125550101", text: "hi" } }), 1760000000000);
    expect(ev.kind).toBe("message");
    const other = parseBlooioWebhook(JSON.stringify({ id: "e2", type: "something_else", data: {} }), 1760000000000);
    expect(other.kind).toBe("ignored");
  });
});
