import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("mock Reddit/Discord/LinkedIn recipient trimming", () => {
  const servers: MockServicesServer[] = [];
  afterEach(async () => { while (servers.length > 0) await servers.pop()!.stop(true); });
  it("trims recipients and refuses blanks", async () => {
    const mock = await startMockServices({ seed: 273 });
    servers.push(mock);
    const post = (path: string, body: unknown) => fetch(`${mock.url}${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect((await post("/social/reddit/api/compose", { to: " alice ", text: "hi" })).status).toBe(200);
    expect((await post("/social/reddit/api/compose", { to: "  ", text: "hi" })).status).toBe(400);
    const discord = await post("/social/discord/api/v10/users/@me/channels", { recipient_id: " bob " });
    expect(discord.status).toBe(200);
    const channel = await discord.json() as { id: string; recipients: Array<{ id: string }> };
    expect(channel.id).toBe("dm_bob");
    expect(channel.recipients[0]?.id).toBe("bob");
    expect((await post("/social/linkedin/v2/invitations", { toHandle: "  " })).status).toBe(400);
    const invite = await post("/social/linkedin/v2/invitations", { toHandle: " carol " });
    expect(invite.status).toBe(201);
    expect((await invite.json() as { toHandle: string }).toHandle).toBe("carol");
  });
});
