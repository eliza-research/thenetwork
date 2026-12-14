import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("blooio-webhook-bare-safety", () => {
  test("blooio-webhook-bare-safety", () => {
    const ev = parseBlooioWebhook(JSON.stringify({ id: "e1", type: "safety.", data: {} }), 1000);
    expect(ev.kind).toBe("ignored");
  });
});
