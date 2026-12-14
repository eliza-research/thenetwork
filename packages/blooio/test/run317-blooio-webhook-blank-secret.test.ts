import { describe, expect, test } from "vitest";
import { signBlooioPayload, verifyBlooioSignature } from "../src/blooio/webhook.ts";

describe("blooio-webhook-blank-secret", () => {
  test("blooio-webhook-blank-secret", () => {
    const h = signBlooioPayload("   ", "{}", 1000);
    expect(verifyBlooioSignature("   ", h, "{}", 1000)).toEqual({ ok: false, reason: "missing" });
  });
});
