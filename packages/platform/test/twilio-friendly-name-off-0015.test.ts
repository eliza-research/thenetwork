import { expect, test, vi } from "vitest";
import { APPS } from "../src/apps.ts";
import { TwilioVerifyProvider } from "../src/otp.ts";

const twilioEnv = {
  OTP_PROVIDER: "twilio",
  TWILIO_ACCOUNT_SID: "test-account",
  TWILIO_AUTH_TOKEN: "test-token",
  TWILIO_VERIFY_SERVICE_SID: "test-service",
};

test.each([" 0 ", "false", "OFF"])("TWILIO_VERIFY_CUSTOM_FRIENDLY_NAME=%s sends no CustomFriendlyName", async (setting) => {
  const send = vi.fn<typeof fetch>(async (_url, init) => {
    const body = new URLSearchParams(String(init?.body));
    expect(body.has("CustomFriendlyName")).toBe(false);
    return Response.json({ sid: "test-verification" }, { status: 201 });
  });
  const provider = new TwilioVerifyProvider({ ...twilioEnv, TWILIO_VERIFY_CUSTOM_FRIENDLY_NAME: setting }, send);
  await expect(provider.send("+12125550101", APPS.career)).resolves.toEqual({ ref: "test-verification" });
});
