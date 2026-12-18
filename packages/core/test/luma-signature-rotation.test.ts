import { createHmac } from "node:crypto";
import { describe, expect, test } from "vitest";
import { verifyLumaProviderWebhookSignature } from "../src/externalEvents.ts";

const secret = "whsec_test";
const body = "{\"type\":\"event.created\"}";
const nowMs = 1_700_000_000_000;
const t = String(nowMs / 1000);
const sign = (s: string) => createHmac("sha256", s).update(`${t}.${body}`).digest("hex");
const good = sign(secret);
const stale = sign("whsec_old");

describe("verifyLumaProviderWebhookSignature during secret rotation", () => {
  test("a header carrying both the old and new signatures verifies", async () => {
    await expect(verifyLumaProviderWebhookSignature(secret, body, `t=${t},v1=${stale},v1=${good}`, nowMs)).resolves.toBe(true);
    await expect(verifyLumaProviderWebhookSignature(secret, body, `t=${t},v1=${good},v1=${stale}`, nowMs)).resolves.toBe(true);
  });

  test("single signatures and wrong signatures keep their readings", async () => {
    await expect(verifyLumaProviderWebhookSignature(secret, body, `t=${t},v1=${good}`, nowMs)).resolves.toBe(true);
    await expect(verifyLumaProviderWebhookSignature(secret, body, `t=${t},v1=${stale}`, nowMs)).resolves.toBe(false);
    await expect(verifyLumaProviderWebhookSignature(secret, body, `t=${t},v1=${stale},v1=${"0".repeat(64)}`, nowMs)).resolves.toBe(false);
    await expect(verifyLumaProviderWebhookSignature(secret, body, `t=${t}`, nowMs)).resolves.toBe(false);
    await expect(verifyLumaProviderWebhookSignature(secret, body, `v1=${good}`, nowMs)).resolves.toBe(false);
  });
});
