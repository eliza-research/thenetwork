import { describe, expect, test } from "vitest";
import { SIM_TWILIO_VERIFY, twilioVerify } from "../src/services/twilio-verify.ts";
import type { TwilioVerificationRecord, TwilioVerifyState } from "../src/state.ts";

function record(patch: Partial<TwilioVerificationRecord>): TwilioVerificationRecord {
  return {
    sid: "VE00000000000000000000000000000001",
    sends: [],
    serviceSid: SIM_TWILIO_VERIFY.serviceSid,
    accountSid: SIM_TWILIO_VERIFY.accountSid,
    to: "+15550001111",
    channel: "sms",
    code: "111111",
    status: "pending",
    attempts: 0,
    maxAttempts: 5,
    createdAtMs: 1_000,
    expiresAtMs: 601_000,
    updatedAtMs: 1_000,
    ...patch,
  };
}

describe("twilio verify pending lookup by number", () => {
  test("a settled later record does not hide an earlier pending verification", () => {
    const earlier = record({});
    const later = record({
      sid: "VE00000000000000000000000000000002",
      code: "222222",
      status: "approved",
      createdAtMs: 2_000,
      updatedAtMs: 2_000,
    });
    const state: TwilioVerifyState = {
      accountSid: SIM_TWILIO_VERIFY.accountSid,
      authToken: SIM_TWILIO_VERIFY.authToken,
      serviceSid: SIM_TWILIO_VERIFY.serviceSid,
      rejectCustomFriendlyName: false,
      records: [earlier, later],
      bySid: new Map([[earlier.sid, earlier], [later.sid, later]]),
    };

    const result = twilioVerify({
      state,
      accountSid: SIM_TWILIO_VERIFY.accountSid,
      serviceSid: SIM_TWILIO_VERIFY.serviceSid,
      endpoint: "VerificationCheck",
      form: new URLSearchParams({ To: "+15550001111", Code: "111111" }),
      nowMs: 3_000,
      ttlMs: 600_000,
      maxAttempts: 5,
      baseUrl: "http://mock",
      nextSequence: () => 3,
      nextCode: () => "333333",
    });

    expect(result.status).toBe(200);
    expect(result.record?.sid).toBe(earlier.sid);
    expect(result.body).toMatchObject({ status: "approved", valid: true });
  });
});
