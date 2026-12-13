import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("work email trimming", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("dedupes recipients case-insensitively and reads a padded soft bounce", async () => {
    const sent = await post("/work-comms/work-email/send", { to: ["A@x.test", "a@x.test"], cc: ["A@X.test", "b@x.test"], subject: "Hi", bounceType: " Soft ", oppId: " opp1 " }, { authorization: "bearer test-key" });
    expect(sent.status).toBe(200);
    const body = (await sent.json()) as { id: string; status: string; to: string[] };
    expect(body.to).toEqual(["A@x.test"]);
    expect(body.status).toBe("soft_bounced");
    const list = (await (await fetch(`${mock.url}/work-comms/work-email/sent?status=${encodeURIComponent(" Soft_Bounced ")}&oppId=opp1`)).json()) as { emails: Array<{ cc: string[] }> };
    expect(list.emails).toHaveLength(1);
    expect(list.emails[0]!.cc).toEqual(["b@x.test"]);
    const reply = await post("/work-comms/work-email/reply", { emailId: ` ${body.id} `, from: "a@x.test", text: "yes" });
    expect(reply.status).toBe(201);
    expect(((await reply.json()) as { emailId: string }).emailId).toBe(body.id);
  });
});
