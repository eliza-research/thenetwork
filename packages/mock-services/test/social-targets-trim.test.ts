import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("social targets", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("trims padded follow and block targets", async () => {
    const follow = (await (await post("/social/instagram/follow", { targetHandle: " @Maya " })).json()) as { target: string };
    expect(follow.target).toBe("maya");
    const block = (await (await post("/social/instagram/block", { targetHandle: " @Maya " })).json()) as { target: string };
    expect(block.target).toBe("maya");
    const unfollow = await fetch(`${mock.url}/social/instagram/follow/${encodeURIComponent(" @Maya ")}`, { method: "DELETE" });
    expect(((await unfollow.json()) as { target: string }).target).toBe("maya");
  });
});
