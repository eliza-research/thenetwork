import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("mock Instagram/TikTok DM recipient trimming", () => {
  const servers: MockServicesServer[] = [];
  afterEach(async () => { while (servers.length > 0) await servers.pop()!.stop(true); });
  it("trims recipients and refuses blanks", async () => {
    const mock = await startMockServices({ seed: 272 });
    servers.push(mock);
    const post = (path: string, body: unknown) => fetch(`${mock.url}${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const ig = await post("/social/instagram/v21.0/me/messages", { recipient: { id: " alice " }, message: { text: "hi" } });
    expect(ig.status).toBe(200);
    expect((await ig.json() as { recipient_id: string }).recipient_id).toBe("alice");
    expect((await post("/social/instagram/v21.0/me/messages", { recipient: { id: "  " }, message: { text: "hi" } })).status).toBe(400);
    expect((await post("/social/tiktok/v2/dm/send", { to_handle: " bob ", text: "hi" })).status).toBe(200);
    expect((await post("/social/tiktok/v2/dm/send", { to_handle: "  ", text: "hi" })).status).toBe(400);
  });
});
