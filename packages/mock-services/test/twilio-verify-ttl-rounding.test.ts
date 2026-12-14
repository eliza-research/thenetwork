import { describe, expect, test } from "vitest";
import { resolveVerifyOtpTtlMs } from "../src/services/twilio.ts";
import type { MockSessionState } from "../src/state.ts";

const stateWith = (verifyTtlMs?: number) => ({ twilioVerify: { verifyTtlMs } }) as unknown as MockSessionState;

describe("resolveVerifyOtpTtlMs rounding", () => {
  test("a positive sub-millisecond TTL does not round to zero", () => {
    expect(resolveVerifyOtpTtlMs(stateWith(0.4), {})).toBe(1);
    expect(resolveVerifyOtpTtlMs(stateWith(undefined), { MOCK_TWILIO_VERIFY_TTL_MS: "0.4" })).toBe(1);
  });

  test("ordinary and invalid values keep their reading", () => {
    expect(resolveVerifyOtpTtlMs(stateWith(1500.6), {})).toBe(1501);
    expect(resolveVerifyOtpTtlMs(stateWith(0), {})).toBe(600_000);
    expect(resolveVerifyOtpTtlMs(stateWith(Number.NaN), { MOCK_TWILIO_VERIFY_TTL_MS: "soon" })).toBe(600_000);
  });
});
