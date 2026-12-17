import { describe, expect, test } from "vitest";
import { SIM_TWILIO_VERIFY, twilioPreflight } from "../src/services/twilio-verify.ts";

const creds = Buffer.from(`${SIM_TWILIO_VERIFY.accountSid}:${SIM_TWILIO_VERIFY.authToken}`).toString("base64");
const preflight = (authorization: string) =>
  twilioPreflight(SIM_TWILIO_VERIFY, authorization, { account: SIM_TWILIO_VERIFY.accountSid });

describe("twilio preflight Basic scheme", () => {
  test("the scheme name is case-insensitive and the separator is whitespace", () => {
    expect(preflight(`Basic ${creds}`).status).toBe(200);
    expect(preflight(`basic ${creds}`).status).toBe(200);
    expect(preflight(`BASIC  ${creds}`).status).toBe(200);
  });
  test("a wrong credential or another scheme still refuses", () => {
    const wrong = Buffer.from(`${SIM_TWILIO_VERIFY.accountSid}:wrong`).toString("base64");
    expect(preflight(`basic ${wrong}`).status).toBe(401);
    expect(preflight(`Bearer ${creds}`).status).toBe(401);
  });
});
