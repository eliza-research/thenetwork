import { afterEach, describe, expect, it } from "vitest";
import { startMockServices } from "../src/index.js";

describe("blooio line state and URI decoding guards", () => {
  const running: Awaited<ReturnType<typeof startMockServices>>[] = [];

  afterEach(async () => {
    while (running.length > 0) {
      const s = running.pop();
      if (s) await s.stop(true);
    }
  });

  it("rejects outbound sends on suspended or inactive lines without incrementing counters", async () => {
    const mock = await startMockServices({ port: 0 });
    running.push(mock);

    const line = [...mock.registry.session().blooioLines.values()][0]!;
    line.suspended = true;

    const suspendedRes = await fetch(`${mock.url}/blooio/v4/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: JSON.stringify({ to: "+15550001111", from: line.phoneNumber, text: "hello" }),
    });
    expect(suspendedRes.status).toBe(403);
    const suspendedBody = (await suspendedRes.json()) as { error: { code: string } };
    expect(suspendedBody.error.code).toBe("line_suspended");
    expect(line.dailyOutboundCount).toBe(0);

    line.suspended = false;
    line.isActive = false;

    const inactiveRes = await fetch(`${mock.url}/blooio/v4/chats/${encodeURIComponent("+15550001111")}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: JSON.stringify({ from: line.phoneNumber, text: "hello" }),
    });
    expect(inactiveRes.status).toBe(403);
    const inactiveBody = (await inactiveRes.json()) as { error: { code: string } };
    expect(inactiveBody.error.code).toBe("line_inactive");
    expect(line.dailyOutboundCount).toBe(0);
  });

  it("returns 400 invalid_request for malformed percent-encoding in route parameters", async () => {
    const mock = await startMockServices({ port: 0 });
    running.push(mock);

    const mediaRes = await fetch(`${mock.url}/blooio/media/%E0%A4%A`);
    expect(mediaRes.status).toBe(400);
    const mediaBody = (await mediaRes.json()) as { error: { code: string } };
    expect(mediaBody.error.code).toBe("invalid_request");

    const chatRes = await fetch(`${mock.url}/blooio/v4/chats/%E0%A4%A/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: JSON.stringify({ text: "hello" }),
    });
    expect(chatRes.status).toBe(400);
    const chatBody = (await chatRes.json()) as { error: { code: string } };
    expect(chatBody.error.code).toBe("invalid_request");

    const capRes = await fetch(`${mock.url}/blooio/v4/channels/%E0%A4%A/capabilities`, {
      headers: { authorization: "Bearer test" },
    });
    expect(capRes.status).toBe(400);
    const capBody = (await capRes.json()) as { error: { code: string } };
    expect(capBody.error.code).toBe("invalid_request");

    const statusRes = await fetch(`${mock.url}/blooio/v4/chats/%E0%A4%A/messages/msg_1/status`, {
      headers: { authorization: "Bearer test" },
    });
    expect(statusRes.status).toBe(400);
    const statusBody = (await statusRes.json()) as { error: { code: string } };
    expect(statusBody.error.code).toBe("invalid_request");
  });
});
