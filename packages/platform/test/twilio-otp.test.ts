import { expect, test, vi } from "vitest";
import { APPS } from "../src/apps.ts";
import { TwilioVerifyProvider } from "../src/otp.ts";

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

test("an oversized Twilio Verify response body is not read into memory or trusted", async () => {
  // Only `status` and `sid` are ever read, so a body far past 16 KiB is not a
  // Verify answer this server should buffer whole on the OTP auth path.
  const padding = "x".repeat(64 * 1024);
  const send = vi.fn<typeof fetch>(async (url) => String(url).endsWith("/Verifications")
    ? Response.json({ sid: "test-verification", padding }, { status: 201 })
    : Response.json({ status: "approved", padding }, { status: 200 }));
  const provider = new TwilioVerifyProvider(twilioEnv, send);

  // The send itself was accepted, so it still resolves (without the untrusted
  // ref, exactly like a malformed body today); the check must not approve.
  await expect(provider.send("+12125550101", APPS.career)).resolves.toEqual({});
  await expect(provider.check("+12125550101", "123456")).resolves.toBe(false);
});
