import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-safety-reason-string", () => {
  test("bloo-safety-reason-string", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "safety.state_changed", data: { action: "reply_only", reasons: "spam reports", phone_number: "+12125550101" } }), 1760000000000);
    expect(ev.kind).toBe("safety");
    if (ev.kind === "safety") expect(ev.reasons).toEqual({ reason: "spam reports" });
  });
});
