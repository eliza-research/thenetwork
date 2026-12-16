import { describe, expect, test } from "vitest";
import { isKnownStatus, toStatus } from "../src/blooio/client.ts";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-status-seen-opened-read", () => {
  test("bloo-status-seen-opened-read", () => {
    expect(toStatus("seen", "queued")).toBe("read");
    expect(toStatus("opened", "queued")).toBe("read");
    expect(isKnownStatus("seen")).toBe(true);
    expect(isKnownStatus("pigeon")).toBe(false);
    const v3 = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.seen", data: { message_id: "m1" } }), 1760000000000);
    expect(v3.kind).toBe("status");
    if (v3.kind === "status") expect(v3.status).toBe("read");
    const v2 = parseBlooioWebhook(JSON.stringify({ event: "message.opened", message_id: "m2" }), 1760000000000);
    expect(v2.kind).toBe("status");
    if (v2.kind === "status") expect(v2.status).toBe("read");
  });
});
