import { describe, expect, test } from "vitest";
import { signBlooioPayload, verifyBlooioSignature } from "../src/blooio/webhook.ts";

describe("bloo-signature-spaced-params", () => {
  test("bloo-signature-spaced-params", () => {
    const header = signBlooioPayload("secret", "{}", 1000);
    expect(verifyBlooioSignature("secret", header.replace("t=", "t = ").replace("v1=", "v1 = "), "{}", 1000).ok).toBe(true);
    expect(verifyBlooioSignature("secret", header, "[]", 1000).ok).toBe(false);
  });
});
