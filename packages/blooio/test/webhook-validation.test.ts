import { describe, expect, test } from "vitest";
import {
  isAllowedMediaUrl,
  parseBlooioWebhook,
  signBlooioPayload,
  verifyBlooioSignature,
} from "../src/blooio/webhook.ts";

describe("Blooio webhook validation guards", () => {
  test("rejects media URLs carrying embedded credentials or non-default ports", () => {
    expect(isAllowedMediaUrl("https://media.blooio.com/attachments/a.jpg")).toBe(true);
    expect(isAllowedMediaUrl("https://cdn.media.blooio.com/attachments/a.jpg")).toBe(true);

    expect(isAllowedMediaUrl("https://evil:secret@media.blooio.com/attachments/a.jpg")).toBe(false);
    expect(isAllowedMediaUrl("https://user@blooio.com/attachments/a.jpg")).toBe(false);
    expect(isAllowedMediaUrl("https://media.blooio.com:8443/attachments/a.jpg")).toBe(false);
  });

  test("rejects webhook signature headers containing duplicate timestamp parameters", () => {
    const secret = "whsec_test_secret_value";
    const body = '{"id":"evt_1","type":"message.received","data":{}}';
    const nowS = 1_700_000_000;
    const valid = signBlooioPayload(secret, body, nowS);
    const sigPart = valid.split(",")[1]!;

    expect(verifyBlooioSignature(secret, valid, body, nowS)).toEqual({ ok: true, timestamp: nowS });
    expect(
      verifyBlooioSignature(secret, `t=${nowS},t=${nowS + 10},${sigPart}`, body, nowS),
    ).toEqual({ ok: false, reason: "malformed" });
  });

  test("handles JSON array payloads, non-group data.group values, and negative timestamps safely", () => {
    const nowMs = 1_700_000_000_000;

    expect(parseBlooioWebhook("[]", nowMs)).toEqual({
      kind: "ignored",
      type: "unknown",
      reason: "not an object",
    });

    const dm = parseBlooioWebhook(
      JSON.stringify({
        id: "evt_dm_1",
        type: "message.received",
        created_at: -500,
        data: {
          message_id: "msg_1",
          sender: "+12125550101",
          text: "hello",
          group: [],
        },
      }),
      nowMs,
    );
    expect(dm.kind).toBe("message");
    if (dm.kind === "message") {
      expect(dm.isGroup).toBe(false);
      expect(dm.receivedAt).toBe(nowMs);
    }
  });
});
