import { describe, expect, test } from "vitest";
import { isKnownStatus, toStatus } from "../src/blooio/client.ts";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-status-success-succeeded-delivered", () => {
  test("bloo-status-success-succeeded-delivered", () => {
    expect(toStatus("success", "queued")).toBe("delivered");
    expect(toStatus("succeeded", "queued")).toBe("delivered");
    expect(isKnownStatus("success")).toBe(true);
    expect(isKnownStatus("pigeon")).toBe(false);
    const v3 = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.success", data: { message_id: "m1" } }), 1760000000000);
    expect(v3.kind).toBe("status");
    if (v3.kind === "status") expect(v3.status).toBe("delivered");
    const v2 = parseBlooioWebhook(JSON.stringify({ event: "message.succeeded", message_id: "m2" }), 1760000000000);
    expect(v2.kind).toBe("status");
    if (v2.kind === "status") expect(v2.status).toBe("delivered");
  });
});
