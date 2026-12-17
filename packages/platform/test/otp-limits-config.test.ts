import { describe, expect, test } from "vitest";
import { OTP_LIMITS, OtpService, type OtpLimits } from "../src/otp.ts";

const service = (limits: Partial<OtpLimits>) =>
  new OtpService({} as never, {} as never, { hashKey: "test-key", limits });

describe("OtpService limit overrides", () => {
  test("non-finite, negative and zero overrides keep the default limits", () => {
    const svc = service({
      ttlMs: Infinity, maxAttempts: NaN, perPhonePerHour: -1,
      globalPerHour: 0, verifyPerIpPerHour: Infinity, minGapMs: NaN,
    });
    expect(svc.limits.ttlMs).toBe(OTP_LIMITS.ttlMs);
    expect(svc.limits.maxAttempts).toBe(OTP_LIMITS.maxAttempts);
    expect(svc.limits.perPhonePerHour).toBe(OTP_LIMITS.perPhonePerHour);
    expect(svc.limits.globalPerHour).toBe(OTP_LIMITS.globalPerHour);
    expect(svc.limits.verifyPerIpPerHour).toBe(OTP_LIMITS.verifyPerIpPerHour);
    expect(svc.limits.minGapMs).toBe(OTP_LIMITS.minGapMs);
  });

  test("valid overrides still apply, floored; a zero gap is allowed", () => {
    const svc = service({ ttlMs: 1234.9, maxAttempts: 3, minGapMs: 0 });
    expect(svc.limits.ttlMs).toBe(1234);
    expect(svc.limits.maxAttempts).toBe(3);
    expect(svc.limits.minGapMs).toBe(0);
    expect(svc.limits.perIpPerHour).toBe(OTP_LIMITS.perIpPerHour);
  });
});
