import { describe, expect, test } from "vitest";
import { isKnownStatus, toStatus } from "../src/blooio/client.ts";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-status-viewed-displayed-read", () => {
  test("bloo-status-viewed-displayed-read", () => {
    expect(toStatus("viewed", "queued")).toBe("read");
    expect(toStatus("displayed", "queued")).toBe("read");
    expect(isKnownStatus("viewed")).toBe(true);
    expect(isKnownStatus("pigeon")).toBe(false);
    const v3 = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.viewed", data: { message_id: "m1" } }), 1760000000000);
    expect(v3.kind).toBe("status");
    if (v3.kind === "status") expect(v3.status).toBe("read");
    const v2 = parseBlooioWebhook(JSON.stringify({ event: "message.displayed", message_id: "m2" }), 1760000000000);
    expect(v2.kind).toBe("status");
    if (v2.kind === "status") expect(v2.status).toBe("read");
    expect(isKnownStatus("constructor")).toBe(false);
    expect(isKnownStatus("toString")).toBe(false);
    expect(isKnownStatus("__proto__")).toBe(false);
    expect(toStatus("constructor", "queued")).toBe("queued");
    expect(toStatus("toString", "queued")).toBe("queued");
  });
});
