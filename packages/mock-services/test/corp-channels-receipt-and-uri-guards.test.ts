import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { startMockServices } from "../src/index.js";

describe("Corp channels twin receipt validation and safe URI decoding", () => {
  const running: Awaited<ReturnType<typeof startMockServices>>[] = [];

  afterEach(async () => {
    while (running.length > 0) {
      const s = running.pop();
      if (s) await s.stop(true);
    }
  });

  it("rejects unsupported receipt statuses and malformed percent-encoding", async () => {
    const mock = await startMockServices({ port: 0 });
    running.push(mock);

    const badUri = await fetch(`${mock.url}/mock/corp/channels/messages/%E0%A4%A/receipt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(badUri.status, 400);
    assert.equal(((await badUri.json()) as { code: string }).code, "INVALID_ENCODING");

    const sendRes = await fetch(`${mock.url}/mock/corp/channels/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel: "sms", to: "+15550001234", body: "hi" }),
    });
    assert.equal(sendRes.status, 201);
    const sent = (await sendRes.json()) as { message: { id: string; status: string } };

    const badStatus = await fetch(`${mock.url}/mock/corp/channels/messages/${sent.message.id}/receipt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "bogus_status" }),
    });
    assert.equal(badStatus.status, 400);
    assert.equal(((await badStatus.json()) as { code: string }).code, "INVALID_STATUS");

    const nonStringStatus = await fetch(`${mock.url}/mock/corp/channels/messages/${sent.message.id}/receipt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: 42 }),
    });
    assert.equal(nonStringStatus.status, 400);
    assert.equal(((await nonStringStatus.json()) as { code: string }).code, "INVALID_STATUS");

    const stored = mock.registry.session().corp.channels.messages.get(sent.message.id)!;
    assert.equal(stored.status, sent.message.status);
  });
});
