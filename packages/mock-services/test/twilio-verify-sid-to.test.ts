import { describe, expect, test } from "vitest";
import { twilioVerify } from "../src/services/twilio-verify.ts";
import type { TwilioVerifyState } from "../src/state.ts";

function setup() {
  const state: TwilioVerifyState = { rejectCustomFriendlyName: false, records: [], bySid: new Map() };
  let seq = 0;
  const req = (endpoint: string, form: Record<string, string>) => ({
    state,
    accountSid: "ACtest",
    serviceSid: "VAtest",
    endpoint,
    form: new URLSearchParams(form),
    nowMs: 1_000,
    ttlMs: 600_000,
    maxAttempts: 5,
    baseUrl: "http://127.0.0.1/mock/twilio",
    nextSequence: () => ++seq,
    nextCode: () => "123456",
  });
  const created = twilioVerify(req("Verifications", { To: "+15551234567", Channel: "sms" }));
  return { state, req, sid: created.record!.sid };
}

describe("twilioVerify check", () => {
  test("a check naming a different number than the sid was sent to is not approved", () => {
    const { req, sid } = setup();
    const wrong = twilioVerify(req("VerificationCheck", { VerificationSid: sid, To: "+15559999999", Code: "123456" }));
    expect(wrong.status).toBe(404);
    const right = twilioVerify(req("VerificationCheck", { VerificationSid: sid, To: "+15551234567", Code: "123456" }));
    expect(right.status).toBe(200);
    expect(right.body).toMatchObject({ status: "approved", to: "+15551234567" });
  });
});
