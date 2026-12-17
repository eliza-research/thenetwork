import { describe, expect, test } from "vitest";
import { isKnownStatus, toStatus } from "../src/blooio/client.ts";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-status-out-for-delivery-dispatched-sent", () => {
  test("bloo-status-out-for-delivery-dispatched-sent", () => {
    expect(toStatus("out_for_delivery", "queued")).toBe("sent");
    expect(toStatus("dispatched", "queued")).toBe("sent");
    expect(isKnownStatus("out_for_delivery")).toBe(true);
    expect(isKnownStatus("pigeon")).toBe(false);
    expect(isKnownStatus("constructor")).toBe(false);
    expect(isKnownStatus("toString")).toBe(false);
    expect(toStatus("__proto__", "queued")).toBe("queued");
    const v3 = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.out_for_delivery", data: { message_id: "m1" } }), 1760000000000);
    expect(v3.kind).toBe("status");
    if (v3.kind === "status") expect(v3.status).toBe("sent");
    const v2 = parseBlooioWebhook(JSON.stringify({ event: "message.dispatched", message_id: "m2" }), 1760000000000);
    expect(v2.kind).toBe("status");
    if (v2.kind === "status") expect(v2.status).toBe("sent");
  });
});
