import { describe, expect, test } from "vitest";
import { parseBlooioWebhook, verifyBlooioSignature, signBlooioPayload } from "../src/blooio/webhook.ts";

describe("bloo-status-errormessage-flat", () => {
  test("bloo-status-errormessage-flat", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "message.failed", data: { message_id: "m1", errorMessage: "number unreachable" } }), 1760000000000);
    expect(ev.kind).toBe("status");
    if (ev.kind === "status") expect(ev.errorMessage).toBe("number unreachable");
  });
});
