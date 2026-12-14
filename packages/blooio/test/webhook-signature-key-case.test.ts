import { describe, expect, test } from "vitest";
import { signBlooioPayload, verifyBlooioSignature } from "../src/blooio/webhook.ts";

const SECRET = "whsec_test_blooio_secret";
const NOW_S = 1_760_000_000;
const BODY = JSON.stringify({ id: "evt_case_1", type: "message.received", data: {} });

describe("Blooio signature header keys", () => {
  test("upper-case and mixed-case keys verify like the canonical keys", () => {
    const signed = signBlooioPayload(SECRET, BODY, NOW_S);
    const [t, v1] = signed.split(",");
    expect(verifyBlooioSignature(SECRET, signed, BODY, NOW_S)).toEqual({ ok: true, timestamp: NOW_S });
    expect(verifyBlooioSignature(SECRET, `${t!.replace("t=", "T=")},${v1!.replace("v1=", "V1=")}`, BODY, NOW_S))
      .toEqual({ ok: true, timestamp: NOW_S });
    expect(verifyBlooioSignature(SECRET, `${v1!.replace("v1=", "V1=")},${t}`, BODY, NOW_S))
      .toEqual({ ok: true, timestamp: NOW_S });
  });

  test("a repeated timestamp under another case is still malformed, and a wrong signature still mismatches", () => {
    const signed = signBlooioPayload(SECRET, BODY, NOW_S);
    const [t, v1] = signed.split(",");
    expect(verifyBlooioSignature(SECRET, `${t},${t!.replace("t=", "T=")},${v1}`, BODY, NOW_S))
      .toEqual({ ok: false, reason: "malformed" });
    const wrong = `T=${NOW_S},V1=${"0".repeat(64)}`;
    expect(verifyBlooioSignature(SECRET, wrong, BODY, NOW_S)).toEqual({ ok: false, reason: "mismatch" });
    expect(verifyBlooioSignature(SECRET, `${signed},v0=${"0".repeat(64)}`, BODY, NOW_S))
      .toEqual({ ok: true, timestamp: NOW_S });
  });
});
