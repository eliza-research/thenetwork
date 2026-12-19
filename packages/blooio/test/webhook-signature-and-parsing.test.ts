import { createHmac } from "node:crypto";
import { describe, expect, test } from "vitest";
import {
  parseBlooioWebhook,
  signBlooioPayload,
  verifyBlooioSignature,
} from "../src/blooio/webhook.ts";

const SECRET = "whsec_test_blooio_secret";
const NOW_S = 1_760_000_000;
const RAW_BODY = JSON.stringify({
  id: "evt_sig_1",
  type: "message.received",
  created_at: NOW_S * 1000,
  data: { message_id: "msg_1", sender: "+12125550101", text: "hello" },
});

function rawHmacHex(secret: string, t: string, body: string): string {
  return createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
}

describe("verifyBlooioSignature strict header and replay-window validation", () => {
  test("rejects leading-zero timestamps and duplicate t= parameters while preserving canonical timestamps and key rotation", () => {
    const validSig = rawHmacHex(SECRET, String(NOW_S), RAW_BODY);
    const zeroSig = rawHmacHex(SECRET, "0", RAW_BODY);

    expect(
      verifyBlooioSignature(SECRET, `t=0${NOW_S},v1=${validSig}`, RAW_BODY, NOW_S),
    ).toEqual({ ok: false, reason: "malformed" });

    expect(
      verifyBlooioSignature(SECRET, `t=000${NOW_S},v1=${validSig}`, RAW_BODY, NOW_S),
    ).toEqual({ ok: false, reason: "malformed" });

    expect(
      verifyBlooioSignature(SECRET, `t=00,v1=${zeroSig}`, RAW_BODY, 0),
    ).toEqual({ ok: false, reason: "malformed" });

    expect(
      verifyBlooioSignature(
        SECRET,
        `t=${NOW_S},t=${NOW_S - 1000},v1=${validSig}`,
        RAW_BODY,
        NOW_S,
      ),
    ).toEqual({ ok: false, reason: "malformed" });

    expect(
      verifyBlooioSignature(
        SECRET,
        `t=${NOW_S},t=${NOW_S},v1=${validSig}`,
        RAW_BODY,
        NOW_S,
      ),
    ).toEqual({ ok: false, reason: "malformed" });

    expect(
      verifyBlooioSignature(SECRET, `t=0,v1=${zeroSig}`, RAW_BODY, 0),
    ).toEqual({ ok: true, timestamp: 0 });

    const rotated = `t=${NOW_S}, v1=${"0".repeat(64)}, v1=${validSig.toUpperCase()}, v2=future`;
    expect(verifyBlooioSignature(SECRET, rotated, RAW_BODY, NOW_S)).toEqual({
      ok: true,
      timestamp: NOW_S,
    });
  });

  test("fails closed on non-finite nowSeconds and non-finite or negative toleranceSeconds", () => {
    const validHeader = signBlooioPayload(SECRET, RAW_BODY, NOW_S);

    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(verifyBlooioSignature(SECRET, validHeader, RAW_BODY, badNow)).toEqual({
        ok: false,
        reason: "stale",
      });
    }

    for (const badTol of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
    ]) {
      expect(verifyBlooioSignature(SECRET, validHeader, RAW_BODY, NOW_S, badTol)).toEqual({
        ok: false,
        reason: "stale",
      });
    }

    expect(verifyBlooioSignature(SECRET, validHeader, RAW_BODY, NOW_S + 300, 300)).toEqual({
      ok: true,
      timestamp: NOW_S,
    });
    expect(verifyBlooioSignature(SECRET, validHeader, RAW_BODY, NOW_S - 300, 300)).toEqual({
      ok: true,
      timestamp: NOW_S,
    });
    expect(verifyBlooioSignature(SECRET, validHeader, RAW_BODY, NOW_S + 301, 300)).toEqual({
      ok: false,
      reason: "stale",
    });
    expect(verifyBlooioSignature(SECRET, validHeader, RAW_BODY, NOW_S, 0)).toEqual({
      ok: true,
      timestamp: NOW_S,
    });
    expect(verifyBlooioSignature(SECRET, validHeader, RAW_BODY, NOW_S + 1, 0)).toEqual({
      ok: false,
      reason: "stale",
    });
  });

  test("rejects malformed v1= entries as malformed and blank headers as missing", () => {
    const validSig = rawHmacHex(SECRET, String(NOW_S), RAW_BODY);

    expect(verifyBlooioSignature(SECRET, "   ", RAW_BODY, NOW_S)).toEqual({
      ok: false,
      reason: "missing",
    });
    expect(verifyBlooioSignature("", `t=${NOW_S},v1=${validSig}`, RAW_BODY, NOW_S)).toEqual({
      ok: false,
      reason: "missing",
    });

    for (const badHeader of [
      `t=${NOW_S},v1=`,
      `t=${NOW_S},v1=not-a-hex-digest`,
      `t=${NOW_S},v1=${"a".repeat(63)}`,
      `t=${NOW_S},v1=bad,v1=${validSig}`,
      `t=${NOW_S},v1=${validSig},v1=`,
      `t=9007199254740992,v1=${"0".repeat(64)}`,
    ]) {
      expect(verifyBlooioSignature(SECRET, badHeader, RAW_BODY, NOW_S)).toEqual({
        ok: false,
        reason: "malformed",
      });
    }

    expect(
      verifyBlooioSignature(SECRET, `t=${NOW_S},v1=${"0".repeat(64)}`, RAW_BODY, NOW_S),
    ).toEqual({ ok: false, reason: "mismatch" });
  });
});

describe("parseBlooioWebhook plain-object guards", () => {
  test("rejects JSON arrays as not an object and ignores array values in nested object fields", () => {
    const nowMs = NOW_S * 1000;

    expect(parseBlooioWebhook("[]", nowMs)).toEqual({
      kind: "ignored",
      type: "unknown",
      reason: "not an object",
    });
    expect(parseBlooioWebhook('[{"type":"message.received"}]', nowMs)).toEqual({
      kind: "ignored",
      type: "unknown",
      reason: "not an object",
    });
    expect(() => parseBlooioWebhook("{invalid-json", nowMs)).toThrow(SyntaxError);

    const dmWithArrayGroup = parseBlooioWebhook(
      JSON.stringify({
        id: "evt_dm_1",
        type: "message.received",
        created_at: nowMs,
        data: {
          message_id: "msg_dm_1",
          sender: "+12125550101",
          text: "hello dm",
          group: [],
          contact: [],
          attachments: [["https://media.blooio.com/ignored.jpg"], { url: "https://media.blooio.com/ok.jpg" }],
        },
      }),
      nowMs,
    );
    expect(dmWithArrayGroup.kind).toBe("message");
    if (dmWithArrayGroup.kind === "message") {
      expect(dmWithArrayGroup.isGroup).toBe(false);
      expect(dmWithArrayGroup.groupId).toBeUndefined();
      expect(dmWithArrayGroup.mediaUrls).toEqual(["https://media.blooio.com/ok.jpg"]);
    }

    const safetyWithArrayReasons = parseBlooioWebhook(
      JSON.stringify({
        id: "evt_safety_1",
        type: "safety.warning",
        created_at: nowMs,
        data: {
          action: "warn",
          reasons: ["spam"],
        },
      }),
      nowMs,
    );
    expect(safetyWithArrayReasons.kind).toBe("safety");
    if (safetyWithArrayReasons.kind === "safety") {
      expect(safetyWithArrayReasons.reasons).toBeUndefined();
    }

    const realGroup = parseBlooioWebhook(
      JSON.stringify({
        id: "evt_grp_1",
        type: "message.received",
        created_at: nowMs,
        data: {
          message_id: "msg_grp_1",
          sender: "+12125550101",
          text: "hello group",
          group: { group_id: "grp_42" },
        },
      }),
      nowMs,
    );
    expect(realGroup.kind).toBe("message");
    if (realGroup.kind === "message") {
      expect(realGroup.isGroup).toBe(true);
      expect(realGroup.groupId).toBe("grp_42");
    }

    const safetyWithObjectReasons = parseBlooioWebhook(
      JSON.stringify({
        id: "evt_safety_2",
        type: "safety.warning",
        created_at: nowMs,
        data: {
          action: "warn",
          reasons: { spam: true },
        },
      }),
      nowMs,
    );
    expect(safetyWithObjectReasons.kind).toBe("safety");
    if (safetyWithObjectReasons.kind === "safety") {
      expect(safetyWithObjectReasons.reasons).toEqual({ spam: true });
    }

    const arrayData = parseBlooioWebhook(
      JSON.stringify({
        id: "evt_arr_data",
        type: "message.received",
        created_at: nowMs,
        data: [],
      }),
      nowMs,
    );
    expect(arrayData).toEqual({
      kind: "ignored",
      eventId: "evt_arr_data",
      type: "message.received",
      reason: "missing message id",
    });
  });
});
