import { describe, expect, it } from "vitest";
import { buildMockServicesEnv, startMockServices } from "../src/index.js";
import { getLastTwilioOtp } from "../src/services/twilio.ts";

type Mock = Awaited<ReturnType<typeof startMockServices>>;

function verifyBase(mock: Mock): { base: string; headers: Record<string, string> } {
  const env = buildMockServicesEnv(mock.url);
  return {
    base: `${env.TWILIO_VERIFY_BASE_URL}/v2/Services/${env.TWILIO_VERIFY_SERVICE_SID}`,
    headers: {
      authorization: `Basic ${Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
    },
  };
}

async function postForm(url: string, headers: Record<string, string>, params: Record<string, string>) {
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: new URLSearchParams(params),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("twilio verify CustomCode", () => {
  it("approves the CustomCode it was sent, checked by SID", async () => {
    const mock = await startMockServices({ port: 0, seed: 11 });
    try {
      const { base, headers } = verifyBase(mock);
      const created = await postForm(`${base}/Verifications`, headers, {
        To: "+15550001001",
        Channel: "sms",
        CustomCode: "731905",
      });
      expect(created.status).toBe(201);
      expect(created.body.status).toBe("pending");
      expect(getLastTwilioOtp(mock.registry.session("default"), "+15550001001")?.code).toBe("731905");
      const checked = await postForm(`${base}/VerificationCheck`, headers, {
        VerificationSid: String(created.body.sid),
        Code: "731905",
      });
      expect(checked.status).toBe(200);
      expect(checked.body.status).toBe("approved");
      expect(checked.body.valid).toBe(true);
    } finally {
      await mock.stop(true);
    }
  });

  it("applies a CustomCode sent on resend to the same pending verification", async () => {
    const mock = await startMockServices({ port: 0, seed: 11 });
    try {
      const { base, headers } = verifyBase(mock);
      const first = await postForm(`${base}/Verifications`, headers, {
        To: "+15550001002",
        Channel: "sms",
      });
      expect(first.status).toBe(201);
      const resent = await postForm(`${base}/Verifications`, headers, {
        To: "+15550001002",
        Channel: "sms",
        CustomCode: "86420",
      });
      expect(resent.status).toBe(201);
      expect(resent.body.sid).toBe(first.body.sid);
      const checked = await postForm(`${base}/VerificationCheck`, headers, {
        To: "+15550001002",
        Code: "86420",
      });
      expect(checked.body.status).toBe("approved");
      expect(checked.body.valid).toBe(true);
    } finally {
      await mock.stop(true);
    }
  });

  it("rejects a CustomCode outside 4 to 10 characters and creates nothing", async () => {
    const mock = await startMockServices({ port: 0, seed: 11 });
    try {
      const { base, headers } = verifyBase(mock);
      for (const customCode of ["123", "12345678901"]) {
        const res = await postForm(`${base}/Verifications`, headers, {
          To: "+15550001003",
          Channel: "sms",
          CustomCode: customCode,
        });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe(60200);
      }
      expect(getLastTwilioOtp(mock.registry.session("default"), "+15550001003")).toBeUndefined();
    } finally {
      await mock.stop(true);
    }
  });

  it("keeps the generated 6-digit code when no CustomCode is sent", async () => {
    const mock = await startMockServices({ port: 0, seed: 11 });
    try {
      const { base, headers } = verifyBase(mock);
      const created = await postForm(`${base}/Verifications`, headers, {
        To: "+15550001004",
        Channel: "sms",
      });
      expect(created.status).toBe(201);
      const code = getLastTwilioOtp(mock.registry.session("default"), "+15550001004")?.code;
      expect(code).toMatch(/^\d{6}$/);
      const checked = await postForm(`${base}/VerificationCheck`, headers, {
        To: "+15550001004",
        Code: String(code),
      });
      expect(checked.body.status).toBe("approved");
      expect(checked.body.valid).toBe(true);
    } finally {
      await mock.stop(true);
    }
  });
});
