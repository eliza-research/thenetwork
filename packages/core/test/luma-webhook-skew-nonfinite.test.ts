import { createHmac } from "node:crypto";
import { describe, expect, test } from "vitest";
import { verifyLumaWebhookSignature } from "../src/externalEvents.ts";

const secret = "test-secret";
const body = "{\"type\":\"guest.registered\"}";
const signature = createHmac("sha256", secret).update(body).digest("hex");
const nowMs = 1_700_000_000_000;
const stale = String(nowMs - 3_600_000);

describe("verifyLumaWebhookSignature freshness", () => {
  test("a non-finite or negative skew refuses a stale delivery", async () => {
    for (const maxSkewMs of [NaN, Infinity, -1]) {
      await expect(verifyLumaWebhookSignature(secret, body, signature, { timestampHeader: stale, nowMs, maxSkewMs })).resolves.toBe(false);
    }
  });

  test("finite skews and the default still decide by age", async () => {
    await expect(verifyLumaWebhookSignature(secret, body, signature, { timestampHeader: stale, nowMs, maxSkewMs: 7_200_000 })).resolves.toBe(true);
    await expect(verifyLumaWebhookSignature(secret, body, signature, { timestampHeader: String(nowMs), nowMs })).resolves.toBe(true);
    await expect(verifyLumaWebhookSignature(secret, body, signature, { timestampHeader: stale, nowMs })).resolves.toBe(false);
    await expect(verifyLumaWebhookSignature(secret, body, "0".repeat(64), { timestampHeader: String(nowMs), nowMs })).resolves.toBe(false);
  });
});
