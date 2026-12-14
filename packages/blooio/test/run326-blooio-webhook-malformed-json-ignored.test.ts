import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("blooio-webhook-malformed-json-ignored", () => {
  test("blooio-webhook-malformed-json-ignored", () => {
    expect(parseBlooioWebhook("{not json", 1000, {})).toEqual({ kind: "ignored", type: "unknown", reason: "malformed json" }); expect(parseBlooioWebhook("", 1000, {}).kind).toBe("ignored");
    expect(parseBlooioWebhook(JSON.stringify({ type: "ping" }), 1000, {}).kind).toBe("ignored");
  });
});
