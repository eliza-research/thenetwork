import { describe, expect, test } from "vitest";
import { TwilioVerifyProvider } from "../src/otp.ts";

describe("plat-twilio-check-status-case", () => {
  test("plat-twilio-check-status-case", async () => {
    const fetchFn = async () => ({ ok: true, status: 200, json: async () => ({ status: "Approved" }) });
    const env = { OTP_PROVIDER: "twilio", TWILIO_ACCOUNT_SID: "sid", TWILIO_AUTH_TOKEN: "token", TWILIO_VERIFY_SERVICE_SID: "svc" };
    expect(await new TwilioVerifyProvider(env, fetchFn as never).check("+12125550101", "123456")).toBe(true);
  });
});
