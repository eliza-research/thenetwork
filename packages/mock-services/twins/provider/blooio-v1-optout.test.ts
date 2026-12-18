import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

describe("blooio v1 send-message opt-out", () => {
  const servers: MockServicesServer[] = [];
  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.stop(true);
  });

  it("blocks the v1 route after an inbound STOP, like v4", async () => {
    const mock = await startMockServices({ seed: 7 });
    servers.push(mock);
    const auth = { "content-type": "application/json", authorization: "Bearer test-key" };

    const ok = await fetch(`${mock.url}/blooio/v1/api/send-message`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ identifier: "+12125550977", message: "hello" }),
    });
    expect(ok.status).toBe(200);

    await fetch(`${mock.url}/_mock/webhooks/trigger`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ service: "blooio", type: "message.received", from: "+12125550977", text: "STOP" }),
    });

    const blocked = await fetch(`${mock.url}/blooio/v1/api/send-message`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ identifier: "+12125550977", message: "follow up" }),
    });
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("recipient_opted_out");

    await fetch(`${mock.url}/_mock/webhooks/trigger`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ service: "blooio", type: "message.received", from: "+12125550977", text: "START" }),
    });
    const resumed = await fetch(`${mock.url}/blooio/v1/api/send-message`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ identifier: "+12125550977", message: "welcome back" }),
    });
    expect(resumed.status).toBe(200);
  });
});
