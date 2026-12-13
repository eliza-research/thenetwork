import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp video disclosure text", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("blank disclosure falls back and the name trims", async () => {
    const created = await post("/mock/corp/video-avatar/sessions", {
      disclosed: true, disclosureText: "   ", counterpartyName: "  Ada  ", counterpartyAge: 30,
    });
    expect(created.status).toBe(201);
    const session = ((await created.json()) as { session: { disclosureText: string; counterpartyName: string } }).session;
    expect(session.disclosureText).toContain("autonomous AI representative");
    expect(session.counterpartyName).toBe("Ada");
  });
});
