import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
import { createMockGmailClient, type MockGmailClient } from "../src/services/gmail-web.ts";

describe("gmail web send respects account faults", () => {
  let mock: MockServicesServer;
  let gm: MockGmailClient;
  const startMs = Date.UTC(2026, 10, 1, 14, 0, 0);

  beforeAll(async () => {
    mock = await startMockServices({
      port: 0,
      clock: new SimClock(startMs),
      seed: 42,
    });
    gm = createMockGmailClient(mock);
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seed: 42, startMs }),
    });
    await gm.setFault("none");
  });

  async function sendMail() {
    const res = await fetch(`${mock.url}/gmail/api/mock-sent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        slot: "1",
        account: "operator@example.test",
        to: ["owner@bleecker.example"],
        subject: "QR Kit",
        bodyText: "Shipping your kit today.",
        bodyHtml: "<p>Shipping your kit today.</p>",
        attachments: ["qr-pack.pdf"],
      }),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  async function sentCount() {
    const state = await gm.state();
    return (state.sent as unknown[]).length;
  }

  async function rowCount() {
    const rowsRes = await fetch(`${mock.url}/gmail/api/rows`);
    const rowsJson = (await rowsRes.json()) as { rows: unknown[] };
    return rowsJson.rows.length;
  }

  it("refuses to send while a captcha challenge is active", async () => {
    await gm.setFault("captcha");
    const res = await sendMail();
    expect(res.status).toBe(403);
    expect(res.json.ok).toBe(false);
    expect(res.json.status).toBe("needs_takeover");
    expect(res.json.challenge_required).toBe(true);
    expect(await sentCount()).toBe(0);
    expect(await rowCount()).toBe(0);
  });

  it("refuses to send while the session is expired", async () => {
    await gm.setFault("session_expired");
    const res = await sendMail();
    expect(res.status).toBe(401);
    expect(res.json.ok).toBe(false);
    expect(res.json.error).toBe("session_expired");
    expect(await sentCount()).toBe(0);
    expect(await rowCount()).toBe(0);
  });

  it("still sends under account mismatch", async () => {
    await gm.setFault("account_mismatch");
    const res = await sendMail();
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(await sentCount()).toBe(1);
  });

  it("sends when no fault is set", async () => {
    const res = await sendMail();
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(await sentCount()).toBe(1);
    expect(await rowCount()).toBe(1);
  });

  it("sends again after the captcha fault clears", async () => {
    await gm.setFault("captcha");
    expect((await sendMail()).status).toBe(403);
    await gm.setFault("none");
    const res = await sendMail();
    expect(res.status).toBe(200);
    expect(await sentCount()).toBe(1);
  });
});
