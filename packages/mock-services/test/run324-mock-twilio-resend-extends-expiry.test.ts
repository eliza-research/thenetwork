import { describe, expect, test } from "vitest";
import { twilioVerify } from "../src/services/twilio-verify.ts";

describe("mock-twilio-resend-extends-expiry", () => {
  test("mock-twilio-resend-extends-expiry", () => {
    const state = { records: [], bySid: new Map(), rejectCustomFriendlyName: false } as never;
    let seq = 0;
    const base = { state, accountSid: "AC1", serviceSid: "VA1", endpoint: "Verifications", nowMs: 0, ttlMs: 600000, maxAttempts: 5, baseUrl: "http://mock.local", nextSequence: () => ++seq, nextCode: () => "123456" };
    twilioVerify({ ...base, form: new URLSearchParams({ To: "+14155550132", Channel: "sms" }) } as never);
    const resent = twilioVerify({ ...base, nowMs: 590000, form: new URLSearchParams({ To: "+14155550132", Channel: "sms" }) } as never);
    expect(resent.record?.expiresAtMs).toBe(1190000);
  });
});
