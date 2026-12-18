import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import {
  createMockGmailClient,
  startMockServices,
  type MockServicesServer,
} from "@vibestack/thenetwork";

describe("Gmail web twin send requires recipients", () => {
  const servers: Array<MockServicesServer> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await s.stop(true);
    }
  });

  async function spawnMock(seed = 101): Promise<MockServicesServer> {
    const mock = await startMockServices({ seed });
    servers.push(mock);
    return mock;
  }

  async function postSent(mock: MockServicesServer, body: Record<string, unknown>) {
    return fetch(`${mock.url}/gmail/api/mock-sent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("rejects a send with no recipients instead of recording it as sent", async () => {
    const mock = await spawnMock(401);
    const gm = createMockGmailClient(mock);
    const res = await postSent(mock, {
      slot: "1",
      account: "operator@example.test",
      to: [],
      subject: "Hello",
      bodyText: "Hi",
    });
    assert.equal(res.status, 400);
    const json = (await res.json()) as { ok: boolean; error?: string };
    assert.equal(json.ok, false);
    assert.equal(json.error, "recipients_required");
    const state = await gm.state();
    assert.equal((state.sent as unknown[]).length, 0);
    const rowsRes = await fetch(`${mock.url}/gmail/api/rows?bucket=sent`);
    const rowsJson = (await rowsRes.json()) as { rows: unknown[] };
    assert.equal(rowsJson.rows.length, 0);
  });

  it("rejects a send whose recipients are all blank", async () => {
    const mock = await spawnMock(402);
    const res = await postSent(mock, {
      slot: "1",
      account: "operator@example.test",
      to: ["", "   "],
      subject: "Hello",
      bodyText: "Hi",
    });
    assert.equal(res.status, 400);
    const json = (await res.json()) as { ok: boolean; error?: string };
    assert.equal(json.ok, false);
    assert.equal(json.error, "recipients_required");
  });

  it("rejects a send with no to field at all", async () => {
    const mock = await spawnMock(403);
    const res = await postSent(mock, {
      slot: "1",
      account: "operator@example.test",
      subject: "Hello",
      bodyText: "Hi",
    });
    assert.equal(res.status, 400);
  });

  it("still sends to a real recipient", async () => {
    const mock = await spawnMock(404);
    const gm = createMockGmailClient(mock);
    const res = await postSent(mock, {
      slot: "1",
      account: "operator@example.test",
      to: ["owner@bleecker.example"],
      subject: "QR Kit",
      bodyText: "Shipping your kit today.",
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { ok: boolean; threadId: string };
    assert.equal(json.ok, true);
    assert.ok(json.threadId.length > 0);
    const state = await gm.state();
    assert.equal((state.sent as unknown[]).length, 1);
  });
});
