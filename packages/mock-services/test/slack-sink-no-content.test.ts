import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("slack webhook sink payload", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42 }); });
  afterAll(async () => { await mock.stop(true); });

  const post = (body: unknown) => fetch(`${mock.url}/webhooks-sink/slack`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  it("refuses a payload with nothing to post, like Slack", async () => {
    expect((await post({})).status).toBe(400);
    expect((await post({ channel: "#alerts" })).status).toBe(400);
    expect((await post({ text: "  " })).status).toBe(400);
    expect((await post({ blocks: [] })).status).toBe(400);
  });

  it("still accepts text, blocks and attachments", async () => {
    expect((await post({ text: "deploy finished" })).status).toBe(200);
    expect((await post({ blocks: [{ type: "section", text: { type: "mrkdwn", text: "hi" } }] })).status).toBe(200);
    expect((await post({ attachments: [{ text: "hi" }] })).status).toBe(200);
  });
});
