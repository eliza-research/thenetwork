import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("mock social post id trimming", () => {
  const servers: MockServicesServer[] = [];
  afterEach(async () => { while (servers.length > 0) await servers.pop()!.stop(true); });
  it("padded publish and media ids find their posts", async () => {
    const mock = await startMockServices({ seed: 276 });
    servers.push(mock);
    const post = (path: string, body: unknown) => fetch(`${mock.url}${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const tt = await post("/social/tiktok/v2/post/publish/video/init", { post_info: { title: "hello" } });
    const publishId = (await tt.json() as { data: { publish_id: string } }).data.publish_id;
    const status = await post("/social/tiktok/v2/post/publish/status/fetch", { publish_id: ` ${publishId} ` });
    expect((await status.json() as { data: { status: string } }).data.status).not.toBe("FAILED");
    const ig = await post("/social/instagram/v21.0/ig_1/media", { caption: "hello" });
    const mediaId = (await ig.json() as { id: string }).id;
    const insights = await fetch(`${mock.url}/social/instagram/v21.0/%20${mediaId}%20/insights`);
    const body = await insights.json() as { data: { name: string; values: { value: number }[] }[] };
    expect(body.data.find(d => d.name === "views")?.values[0]?.value).toBeGreaterThan(0);
  });
});
