import { describe, expect, test } from "vitest";
import { isKnownStatus, toStatus } from "../src/blooio/client.ts";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-status-awaiting-dispatch-queued", () => {
  test("bloo-status-awaiting-dispatch-queued", () => {
    expect(toStatus("awaiting_dispatch", "queued")).toBe("queued");
    expect(toStatus("queued_for_delivery", "queued")).toBe("queued");
    expect(isKnownStatus("awaiting_dispatch")).toBe(true);
    expect(isKnownStatus("pigeon")).toBe(false);
    expect(isKnownStatus("constructor")).toBe(false);
    expect(isKnownStatus("toString")).toBe(false);
    expect(toStatus("__proto__", "queued")).toBe("queued");
    const v3 = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.awaiting_dispatch", data: { message_id: "m1" } }), 1760000000000);
    expect(v3.kind).toBe("status");
    if (v3.kind === "status") expect(v3.status).toBe("queued");
    const v2 = parseBlooioWebhook(JSON.stringify({ event: "message.queued_for_delivery", message_id: "m2" }), 1760000000000);
    expect(v2.kind).toBe("status");
    if (v2.kind === "status") expect(v2.status).toBe("queued");
  });
});
