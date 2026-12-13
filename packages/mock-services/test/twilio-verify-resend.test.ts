import { describe, expect, it } from "vitest";
import { twilioVerify } from "../src/services/twilio-verify.ts";
describe("twilio verify resend", () => {
  it("resending a pending verification extends its expiry", () => {
    const state = { records: [] as unknown[], bySid: new Map(), rejectCustomFriendlyName: false };
    const base = {
      state: state as never, accountSid: "AC1", serviceSid: "VA1", endpoint: "Verifications",
      ttlMs: 60_000, maxAttempts: 5, baseUrl: "https://example.test",
      nextSequence: () => 1, nextCode: () => "123456",
    };
    const form = () => new URLSearchParams({ To: "+12125550199", Channel: "sms" });
    const first = twilioVerify({ ...base, form: form(), nowMs: 1_000 });
    const second = twilioVerify({ ...base, form: form(), nowMs: 50_000 });
    expect(second.record).toBe(first.record);
    expect(second.record?.expiresAtMs).toBe(110_000);
  });
});
