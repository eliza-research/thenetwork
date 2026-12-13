import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("gmail web normalisation", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("routes padded kind/bucket rows and arms a padded fault", async () => {
    const inject = await post("/_mock/gmail/inject", { kind: " Stop ", threadId: " thr1 ", from: " a@x.test ", subject: " STOP " });
    expect(inject.status).toBe(200);
    const rows = (await (await fetch(`${mock.url}/gmail/api/rows?bucket=${encodeURIComponent(" Inbox ")}`)).json()) as { rows: Array<{ threadId: string; kind?: string; bucket: string }> };
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]!.threadId).toBe("thr1");
    expect(rows.rows[0]!.kind).toBe("stop");
    const fault = (await (await post("/_mock/gmail/fault", { fault: " Captcha " })).json()) as { fault: string };
    expect(fault.fault).toBe("captcha");
  });
});
