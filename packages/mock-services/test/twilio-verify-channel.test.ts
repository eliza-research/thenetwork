import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("twilio verify channel", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const form = (path: string, fields: Record<string, string>) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from("ACtest123:tok").toString("base64")}` }, body: new URLSearchParams(fields).toString() });
  it("rejects an unknown channel, normalises SMS and binds sid checks to To", async () => {
    const bad = await form("/twilio/verify/v2/Services/VAtest123/Verifications", { To: "+12125550199", Channel: "banana" });
    expect(bad.status).toBe(400);
    const ok = await form("/twilio/verify/v2/Services/VAtest123/Verifications", { To: "+12125550199", Channel: " SMS " });
    expect(ok.status).toBe(201);
    const created = (await ok.json()) as { sid: string; channel: string };
    expect(created.channel).toBe("sms");
    const mismatch = await form("/twilio/verify/v2/Services/VAtest123/VerificationCheck", { VerificationSid: created.sid, To: "+12125550200", Code: "000000" });
    expect(mismatch.status).toBe(404);
  });
});
