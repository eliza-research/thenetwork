import { describe, expect, test } from "vitest";
import { signBlooioPayload, verifyBlooioSignature } from "../src/blooio/webhook.ts";

describe("bloo-webhook-signature-key-case", () => {
  test("bloo-webhook-signature-key-case", () => {
    const header = signBlooioPayload("secret", "{}", 1000).replace("t=", "T=").replace("v1=", "V1=");
    expect(verifyBlooioSignature("secret", header, "{}", 1000)).toEqual({ ok: true, timestamp: 1000 });
    expect(verifyBlooioSignature("secret", header, "{ }", 1000).ok).toBe(false);
  });
});
