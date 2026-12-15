import { describe, expect, test } from "vitest";
import { signBlooioPayload, verifyBlooioSignature } from "../src/blooio/webhook.ts";

describe("bloo-verify-signature-param-case", () => {
  test("bloo-verify-signature-param-case", () => {
    const header = signBlooioPayload("secret", "{}", 1000);
    expect(verifyBlooioSignature("secret", header, "{}", 1000).ok).toBe(true);
    expect(verifyBlooioSignature("secret", header.replace("t=", "T=").replace("v1=", "V1="), "{}", 1000).ok).toBe(true);
    expect(verifyBlooioSignature("secret", header, "[]", 1000).ok).toBe(false);
  });
});
