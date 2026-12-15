import { describe, expect, test } from "vitest";
import { signBlooioPayload, verifyBlooioSignature } from "../src/blooio/webhook.ts";

describe("bloo-signature-semicolon-separator", () => {
  test("bloo-signature-semicolon-separator", () => {
    const secret = "test-secret";
    const header = signBlooioPayload(secret, "raw-body", 1760000000).replace(",", "; ");
    expect(verifyBlooioSignature(secret, header, "raw-body", 1760000000)).toEqual({ ok: true, timestamp: 1760000000 });
    expect(verifyBlooioSignature(secret, header, "other-body", 1760000000).ok).toBe(false);
  });
});
