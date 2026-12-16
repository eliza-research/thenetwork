import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-safety-phone-number-camel", () => {
  test("bloo-safety-phone-number-camel", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "safety.line_blocked", data: { action: "blocked", phoneNumber: "+12125550101" } }), 1760000000000);
    expect(ev.kind).toBe("safety");
    if (ev.kind === "safety") expect(ev.line).toBe("+12125550101");
  });
});
