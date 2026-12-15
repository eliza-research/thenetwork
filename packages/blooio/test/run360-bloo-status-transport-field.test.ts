import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-status-transport-field", () => {
  test("bloo-status-transport-field", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.delivered", data: { message_id: "m1", transport: "imessage" } }), 1760000000000);
    expect(ev.kind).toBe("status");
    if (ev.kind === "status") expect(ev.transport).not.toBeUndefined();
  });
});
