import { expect, test, vi } from "vitest";
import { APPS } from "../src/apps.ts";
import { TwilioVerifyProvider } from "../src/otp.ts";
import { otpConfigProblems, otpCredential } from "../src/otp-config.ts";

const twilioEnv = {
  OTP_PROVIDER: "twilio",
  TWILIO_ACCOUNT_SID: "test-account",
  TWILIO_AUTH_TOKEN: "test-token",
  TWILIO_VERIFY_SERVICE_SID: "test-service",
};

test.each([
  { label: "the Verify service name", setting: "0", sendsCustomName: false },
  { label: "the app name", setting: undefined, sendsCustomName: true },
])("sends one verification using $label", async ({ setting, sendsCustomName }) => {
  const send = vi.fn<typeof fetch>(async (_url, init) => {
    const body = new URLSearchParams(String(init?.body));
    if (body.has("CustomFriendlyName") && !sendsCustomName) {
      return Response.json({ code: 60204 }, { status: 403 });
    }
    return Response.json({ sid: "test-verification" }, { status: 201 });
  });
  const provider = new TwilioVerifyProvider({ ...twilioEnv, TWILIO_VERIFY_CUSTOM_FRIENDLY_NAME: setting }, send);

  await expect(provider.send("+12125550101", APPS.career)).resolves.toEqual({ ref: "test-verification" });
  expect(send).toHaveBeenCalledOnce();
  const [url, init] = send.mock.calls[0]!;
  expect(url).toBe("https://verify.twilio.com/v2/Services/test-service/Verifications");
  expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
    To: "+12125550101",
    Channel: "sms",
    ...(sendsCustomName ? { CustomFriendlyName: APPS.career.name } : {}),
  });
});

test("padded credentials are trimmed before they reach the provider", async () => {
  expect(otpCredential("  test-account\n")).toBe("test-account");
  expect(otpCredential("   ")).toBeUndefined();
  expect(otpConfigProblems({ ...twilioEnv, TWILIO_ACCOUNT_SID: "  " } as never)).toEqual(["TWILIO_ACCOUNT_SID"]);
  const send = vi.fn<typeof fetch>(async () => Response.json({ sid: "test-verification" }, { status: 201 }));
  const provider = new TwilioVerifyProvider({
    OTP_PROVIDER: "twilio",
    TWILIO_ACCOUNT_SID: " test-account ",
    TWILIO_AUTH_TOKEN: " test-token\n",
    TWILIO_VERIFY_SERVICE_SID: " test-service ",
  }, send);
  await provider.send("+12125550101", APPS.career);
  const [url, init] = send.mock.calls[0]!;
  expect(url).toBe("https://verify.twilio.com/v2/Services/test-service/Verifications");
  expect((init?.headers as Record<string, string>).authorization).toBe(`Basic ${btoa("test-account:test-token")}`);
});
