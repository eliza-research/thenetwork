import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("cf access normalisation", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("normalises aud/amr and floors token times", async () => {
    const mint = await post("/_mock/cf-access/mint", { email: " Maya@Example.COM ", aud: [" aud1 ", "", "aud1"], amr: [" mfa ", "mfa"], exp: 2000000000.9, country: " us " });
    expect(mint.status).toBe(200);
    const { token } = (await mint.json()) as { token: string };
    const payload = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
    expect(payload.aud).toEqual(["aud1"]);
    expect(payload.amr).toEqual(["mfa"]);
    expect(payload.exp).toBe(2000000000);
    expect(payload.country).toBe("US");
    expect(payload.email).toBe("maya@example.com");
  });
});
