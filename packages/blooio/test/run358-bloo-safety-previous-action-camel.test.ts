import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-safety-previous-action-camel", () => {
  test("bloo-safety-previous-action-camel", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "safety.state_changed", data: { action: "reply_only", previousAction: "normal", phone_number: "+12125550101" } }), 1760000000000);
    expect(ev.kind).toBe("safety");
    if (ev.kind === "safety") expect(ev.previousAction).toBe("normal");
  });
});
