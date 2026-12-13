import { describe, expect, it } from "vitest";
import { twilioPreflight, twilioVerify } from "../src/services/twilio-verify.ts";
describe("twilio verify preflight and check status", () => {
  it("basic scheme case and padded service id pass, spaced code approves, exhausted wrong code cancels", () => {
    const auth = `basic  ${Buffer.from("ACtest123:tok").toString("base64")} `;
    expect(twilioPreflight({ accountSid: "ACtest123", authToken: "tok", serviceSid: "VAtest123" }, auth, { service: " VAtest123 " }).status).toBe(200);
    const state = { records: [], bySid: new Map(), rejectCustomFriendlyName: false } as never;
    let seq = 0;
    const req = (endpoint: string, fields: Record<string, string>) => ({
      state, accountSid: "ACtest123", serviceSid: "VAtest123", endpoint,
      form: new URLSearchParams(fields), nowMs: 1000, ttlMs: 60000, maxAttempts: 1,
      baseUrl: "https://mock.test", nextSequence: () => ++seq, nextCode: () => "123456",
    }) as never;
    expect(twilioVerify(req("Verifications", { To: "+12125550199", Channel: "sms" })).status).toBe(201);
    const wrong = twilioVerify(req("VerificationCheck", { To: "+12125550199", Code: "000000" }));
    expect((wrong.body as { status: string }).status).toBe("canceled");
    expect(twilioVerify(req("Verifications", { To: "+12125550200", Channel: "sms" })).status).toBe(201);
    const ok = twilioVerify(req("VerificationCheck", { To: "+12125550200", Code: "123 456" }));
    expect((ok.body as { status: string }).status).toBe("approved");
  });
});
