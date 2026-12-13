import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("mock social route id trimming", () => {
  const servers: MockServicesServer[] = [];
  afterEach(async () => { while (servers.length > 0) await servers.pop()!.stop(true); });
  it("padded route ids resolve to the clean records", async () => {
    const mock = await startMockServices({ seed: 277 });
    servers.push(mock);
    const post = (path: string, body: unknown) => fetch(`${mock.url}${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const channel = await (await post("/social/discord/api/v10/users/@me/channels", { recipient_id: "bob" })).json() as { id: string };
    const sent = await post(`/social/discord/api/v10/channels/%20${channel.id}%20/messages`, { content: "hi" });
    expect(sent.status).toBe(200);
    expect((await sent.json() as { channel_id: string }).channel_id).toBe(channel.id);
    const invite = await (await post("/social/linkedin/v2/invitations", { toHandle: "carol" })).json() as { id: string };
    const withdrawn = await fetch(`${mock.url}/social/linkedin/v2/invitations/%20${invite.id}%20`, { method: "DELETE" });
    expect(withdrawn.status).toBe(200);
    const video = await (await post("/social/youtube_shorts/v3/videos", { title: "Short" })).json() as { id: string };
    const uploaded = await fetch(`${mock.url}/social/youtube_shorts/upload/youtube/v3/videos?upload_id=%20${video.id}%20`, { method: "PUT" });
    expect(uploaded.status).toBe(200);
    expect((await uploaded.json() as { id: string }).id).toBe(video.id);
  });
});
