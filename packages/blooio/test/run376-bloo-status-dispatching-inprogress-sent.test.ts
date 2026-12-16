import { describe, expect, test } from "vitest";
import { isKnownStatus, toStatus } from "../src/blooio/client.ts";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-status-dispatching-inprogress-sent", () => {
  test("bloo-status-dispatching-inprogress-sent", () => {
    expect(toStatus("dispatching", "queued")).toBe("sent");
    expect(toStatus("in_progress", "queued")).toBe("sent");
    expect(isKnownStatus("dispatching")).toBe(true);
    expect(isKnownStatus("pigeon")).toBe(false);
    const v3 = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.dispatching", data: { message_id: "m1" } }), 1760000000000);
    expect(v3.kind).toBe("status");
    if (v3.kind === "status") expect(v3.status).toBe("sent");
    const v2 = parseBlooioWebhook(JSON.stringify({ event: "message.in_progress", message_id: "m2" }), 1760000000000);
    expect(v2.kind).toBe("status");
    if (v2.kind === "status") expect(v2.status).toBe("sent");
    expect(isKnownStatus("constructor")).toBe(false);
    expect(isKnownStatus("toString")).toBe(false);
    expect(isKnownStatus("__proto__")).toBe(false);
    expect(toStatus("constructor", "queued")).toBe("queued");
    expect(toStatus("toString", "queued")).toBe("queued");
    expect(toStatus("in-progress", "queued")).toBe("sent");
    const v3h = parseBlooioWebhook(JSON.stringify({ id: "e3", type: "message.in-progress", data: { message_id: "m3" } }), 1760000000000);
    expect(v3h.kind).toBe("status");
    if (v3h.kind === "status") expect(v3h.status).toBe("sent");
    const v2h = parseBlooioWebhook(JSON.stringify({ event: "message.in-progress", message_id: "m4" }), 1760000000000);
    expect(v2h.kind).toBe("status");
    if (v2h.kind === "status") expect(v2h.status).toBe("sent");
  });
});
