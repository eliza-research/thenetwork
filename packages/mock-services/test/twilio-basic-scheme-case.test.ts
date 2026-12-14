import { describe, expect, test } from "vitest";
import { SIM_TWILIO_VERIFY, twilioPreflight } from "../src/services/twilio-verify.ts";

describe("twilioPreflight authorization scheme case", () => {
  test("reads the Basic scheme in any case, with the credentials still exact", () => {
    const creds = Buffer.from(`${SIM_TWILIO_VERIFY.accountSid}:${SIM_TWILIO_VERIFY.authToken}`).toString("base64");
    const target = { account: SIM_TWILIO_VERIFY.accountSid };
    expect(twilioPreflight(SIM_TWILIO_VERIFY, `Basic ${creds}`, target).status).toBe(200);
    expect(twilioPreflight(SIM_TWILIO_VERIFY, `basic ${creds}`, target).status).toBe(200);
    expect(twilioPreflight(SIM_TWILIO_VERIFY, `BASIC ${creds}`, target).status).toBe(200);
    expect(twilioPreflight(SIM_TWILIO_VERIFY, `BaSiC ${creds}`, target).status).toBe(200);
    const wrong = Buffer.from(`${SIM_TWILIO_VERIFY.accountSid}:wrong-token`).toString("base64");
    expect(twilioPreflight(SIM_TWILIO_VERIFY, `basic ${wrong}`, target).status).toBe(401);
    expect(twilioPreflight(SIM_TWILIO_VERIFY, `Bearer ${creds}`, target).status).toBe(401);
    expect(twilioPreflight(SIM_TWILIO_VERIFY, `Basic${creds}`, target).status).toBe(401);
    expect(twilioPreflight(SIM_TWILIO_VERIFY, null, target).status).toBe(401);
  });
});
