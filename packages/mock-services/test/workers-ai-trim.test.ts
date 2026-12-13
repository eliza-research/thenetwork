import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("workers ai trimming", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("answers a padded safety question and trims the account id", async () => {
    const res = await post(`/cf/client/v4/accounts/${encodeURIComponent(" acct1 ")}/ai/run/@cf/cloudflare/clef`, {
      images: [Buffer.from("MOCK_UNSAFE_MINOR").toString("base64")],
      questions: { " unsafe.minor ": { type: " Noul " } },
    }, { authorization: "bearer test-key" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { answers: Record<string, { noul: number }> } };
    expect(body.result.answers["unsafe.minor"]!.noul).toBe(0.96);
  });
});
