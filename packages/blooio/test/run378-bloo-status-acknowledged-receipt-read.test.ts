import { describe, expect, test } from "vitest";
import { isKnownStatus, toStatus } from "../src/blooio/client.ts";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-status-acknowledged-receipt-read", () => {
  test("bloo-status-acknowledged-receipt-read", () => {
    expect(toStatus("acknowledged", "queued")).toBe("delivered");
    expect(toStatus("receipt_confirmed", "queued")).toBe("delivered");
    expect(isKnownStatus("acknowledged")).toBe(true);
    expect(isKnownStatus("pigeon")).toBe(false);
    expect(isKnownStatus("constructor")).toBe(false);
    expect(isKnownStatus("toString")).toBe(false);
    expect(toStatus("__proto__", "queued")).toBe("queued");
    const v3 = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.acknowledged", data: { message_id: "m1" } }), 1760000000000);
    expect(v3.kind).toBe("status");
    if (v3.kind === "status") expect(v3.status).toBe("delivered");
    const v2 = parseBlooioWebhook(JSON.stringify({ event: "message.receipt_confirmed", message_id: "m2" }), 1760000000000);
    expect(v2.kind).toBe("status");
    if (v2.kind === "status") expect(v2.status).toBe("delivered");
    expect(toStatus("receipt-confirmed", "queued")).toBe("delivered");
    expect(toStatus("read", "queued")).toBe("read");
  });
});
