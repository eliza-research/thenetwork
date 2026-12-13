import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("twilio trimming", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const form = (path: string, fields: Record<string, string>) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
  it("padded To still hits the opt-out and blank To is refused", async () => {
    await post("/_mock/webhooks/trigger", { service: "twilio", type: "sms.received", from: "+12125550921", body: "STOP" });
    const padded = await form("/twilio/2010-04-01/Accounts/ACmock/Messages.json", { To: " +12125550921 ", From: "+14155550100", Body: "hi" });
    expect(padded.status).toBe(400);
    expect(((await padded.json()) as { code: number }).code).toBe(21610);
    const blank = await form("/twilio/2010-04-01/Accounts/ACmock/Messages.json", { To: "   ", From: "+14155550100", Body: "hi" });
    expect(blank.status).toBe(400);
    const lookup = await fetch(`${mock.url}/twilio/lookups/v2/PhoneNumbers/${encodeURIComponent(" +12125550921 ")}`);
    expect(((await lookup.json()) as { valid: boolean }).valid).toBe(true);
  });
});
