import { describe, expect, test } from "vitest";
import { devOtpCodeFromEnv, TwilioVerifyProvider } from "../src/otp.ts";

describe("platform-twilio-friendly-name-false", () => {
  test("platform-twilio-friendly-name-false", () => {
    let body = "";
    const fetchFn = (async (_url: string, init: { body: string }) => { body = init.body; return new Response(JSON.stringify({ sid: "VE1" }), { status: 200 }); }) as never;
    const p = new TwilioVerifyProvider({ OTP_PROVIDER: "twilio", TWILIO_ACCOUNT_SID: "AC1", TWILIO_AUTH_TOKEN: "t", TWILIO_VERIFY_SERVICE_SID: "VA1", TWILIO_VERIFY_CUSTOM_FRIENDLY_NAME: "false" } as never, fetchFn);
    await p.send("+12125550101", { name: "Slop" } as never);
    expect(body).not.toContain("CustomFriendlyName");
  });
});
