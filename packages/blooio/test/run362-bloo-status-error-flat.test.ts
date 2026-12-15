import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-status-error-flat", () => {
  test("bloo-status-error-flat", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.failed", data: { message_id: "m1", error_code: "undeliverable", error_message: "number unreachable" } }), 1760000000000);
    expect(ev.kind).toBe("status");
    if (ev.kind === "status") expect(ev.errorCode).toBe("undeliverable");
    if (ev.kind === "status") expect(ev.errorMessage).toBe("number unreachable");
  });
});
