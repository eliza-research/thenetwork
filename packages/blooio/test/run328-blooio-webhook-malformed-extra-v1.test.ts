import { describe, expect, test } from "vitest";
import { signBlooioPayload, verifyBlooioSignature } from "../src/blooio/webhook.ts";

describe("blooio-webhook-malformed-extra-v1", () => {
  test("blooio-webhook-malformed-extra-v1", () => {
    const header = signBlooioPayload("secret", "{}", 1000); expect(verifyBlooioSignature("secret", `${header},v1=zz`, "{}", 1000).ok).toBe(true);
    const header2 = signBlooioPayload("secret", "{}", 1000); expect(verifyBlooioSignature("secret", header2, "{}", 1000).ok).toBe(true); expect(verifyBlooioSignature("secret", "t=1000,v1=zz", "{}", 1000).ok).toBe(false);
  });
});
