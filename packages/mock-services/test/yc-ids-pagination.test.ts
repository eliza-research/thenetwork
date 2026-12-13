import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("yc ids and pagination", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  it("trims intro target and floors pagination", async () => {
    const jobs = (await (await fetch(`${mock.url}/jobs/yc/jobs?limit=2.9&page=1.9`)).json()) as { jobs: Array<{ id: string }>; page: number };
    expect(jobs.page).toBe(1);
    expect(jobs.jobs).toHaveLength(2);
    const res = await post("/jobs/yc/intros", { targetKind: " Job ", targetId: ` ${jobs.jobs[0]!.id} `, senderName: " Maya ", senderEmail: " maya@example.com " });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { intro: { id: string; targetKind: string; senderName: string } };
    expect(body.intro.targetKind).toBe("job");
    expect(body.intro.senderName).toBe("Maya");
    const accept = await post(`/jobs/yc/intros/${encodeURIComponent(` ${body.intro.id} `)}/accept`, {});
    expect(accept.status).toBe(200);
  });
});
