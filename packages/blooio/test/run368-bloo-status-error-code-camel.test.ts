import { describe, expect, test } from "vitest";
import { parseBlooioWebhook, verifyBlooioSignature, signBlooioPayload } from "../src/blooio/webhook.ts";

describe("bloo-status-error-code-camel", () => {
  test("bloo-status-error-code-camel", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.failed", data: { message_id: "m1", errorCode: "number_unreachable" } }), 1760000000000);
    expect(ev.kind).toBe("status");
    if (ev.kind === "status") expect(ev.errorCode).toBe("number_unreachable");
  });
});
