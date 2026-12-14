import { describe, expect, test } from "vitest";
import { twilioVerify } from "../src/services/twilio-verify.ts";

describe("mock-twilio-maxattempts-nan", () => {
  test("mock-twilio-maxattempts-nan", () => {
    const state = { records: [], bySid: new Map(), rejectCustomFriendlyName: false } as never;
    const form = new URLSearchParams({ To: "+12125550147", Channel: "sms" });
    const result = twilioVerify({ state, accountSid: "AC1", serviceSid: "VA1", endpoint: "Verifications", form, nowMs: 0, ttlMs: 60000, maxAttempts: Number.NaN, baseUrl: "http://x.test", nextSequence: () => 1, nextCode: () => "123456" } as never) as { record: { maxAttempts: number } };
    expect(result.record.maxAttempts).toBe(5);
  });
});
