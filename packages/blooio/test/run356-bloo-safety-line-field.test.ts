import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-safety-line-field", () => {
  test("bloo-safety-line-field", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "safety.state_changed", data: { action: "reply_only", line: "+12125550101" } }), 1760000000000);
    expect(ev.kind).toBe("safety");
    if (ev.kind === "safety") expect(ev.line).toBe("+12125550101");
  });
});
