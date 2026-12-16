import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-status-failure-reason", () => {
  test("bloo-status-failure-reason", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.failed", data: { message_id: "m1", failure_reason: "number unreachable" } }), 1760000000000);
    expect(ev.kind).toBe("status");
    if (ev.kind === "status") expect(ev.errorMessage).toBe("number unreachable");
  });
});
