import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("mock X DM recipient trimming", () => {
  const servers: MockServicesServer[] = [];
  afterEach(async () => { while (servers.length > 0) await servers.pop()!.stop(true); });
  it("normalises the recipient and refuses blanks", async () => {
    const mock = await startMockServices({ seed: 271 });
    servers.push(mock);
    const post = (path: string) => fetch(`${mock.url}${path}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    const sent = await post("/social/x/2/dm_conversations/with/%20%40Alice%20/messages");
    expect(sent.status).toBe(201);
    const body = await sent.json() as { data: { dm_conversation_id: string } };
    expect(body.data.dm_conversation_id).toBe("conv_alice");
    expect((await post("/social/x/2/dm_conversations/with/%20/messages")).status).toBe(400);
  });
});
