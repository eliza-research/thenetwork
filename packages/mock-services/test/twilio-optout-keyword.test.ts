import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("Twilio inbound opt-out keywords", () => {
  const servers: MockServicesServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await s.stop(true);
    }
  });

  async function triggerInbound(mock: MockServicesServer, from: string, body: string) {
    const res = await fetch(`${mock.url}/_mock/webhooks/trigger`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ service: "twilio", type: "sms.received", from, body }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { ok: boolean; optOut: boolean };
  }

  async function sendSms(mock: MockServicesServer, to: string, from = "+14155550100") {
    return fetch(`${mock.url}/twilio/2010-04-01/Accounts/ACmock/Messages.json`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ To: to, From: from, Body: "Follow up" }).toString(),
    });
  }

  it("does not opt out a sender whose message merely starts with a keyword", async () => {
    const mock = await startMockServices({ seed: 11 });
    servers.push(mock);

    const triggered = await triggerInbound(mock, "+12125550911", "Cancel my appointment tomorrow");
    expect(triggered.optOut).toBe(false);

    const sms = await sendSms(mock, "+12125550911");
    expect(sms.status).toBe(201);
  });

  it("opts out on the exact STOPALL keyword and blocks later sends with 21610", async () => {
    const mock = await startMockServices({ seed: 11 });
    servers.push(mock);

    const triggered = await triggerInbound(mock, "+12125550912", "STOPALL");
    expect(triggered.optOut).toBe(true);

    const sms = await sendSms(mock, "+12125550912");
    expect(sms.status).toBe(400);
    expect(((await sms.json()) as { code: number }).code).toBe(21610);
  });

  it("keeps STOP and START on the same number across padded SMS addresses", async () => {
    const mock = await startMockServices({ seed: 11 });
    servers.push(mock);
    const phone = "+12125550915";
    const padded = ` ${phone}\t`;
    const line = "+14155550100";

    await triggerInbound(mock, padded, "STOP");
    for (const to of [phone, padded]) {
      const blocked = await sendSms(mock, to);
      expect.soft(blocked.status).toBe(400);
      expect.soft(await blocked.json()).toMatchObject({ code: 21610 });
    }
    await triggerInbound(mock, phone, "START");
    const allowed = await sendSms(mock, padded, ` ${line} `);
    expect.soft(allowed.status).toBe(201);
    expect.soft(await allowed.json()).toMatchObject({ to: phone, from: line });

    const state = await fetch(`${mock.url}/_mock/state/twilio`);
    expect(await state.json()).toMatchObject({
      messages: [
        { from: phone, body: "STOP" },
        { from: phone, body: "START" },
        { to: phone, from: line, body: "Follow up" },
      ],
    });
  });

  it("refuses blank SMS destinations and senders before queueing", async () => {
    const mock = await startMockServices({ seed: 11 });
    servers.push(mock);
    for (const [to, from] of [["  ", "+14155550100"], ["+12125550915", "\t"]] as const) {
      const response = await sendSms(mock, to, from);
      expect.soft(response.status).toBe(400);
      expect.soft(await response.json()).toMatchObject({ code: 21211 });
    }
    const state = await fetch(`${mock.url}/_mock/state/twilio`);
    expect(await state.json()).toMatchObject({ messages: [] });
  });

  it("does not clear an opt-out for a message that merely starts with YES", async () => {
    const mock = await startMockServices({ seed: 11 });
    servers.push(mock);

    await triggerInbound(mock, "+12125550914", "STOP");
    await triggerInbound(mock, "+12125550914", "Yes please send the details");

    const sms = await sendSms(mock, "+12125550914");
    expect(sms.status).toBe(400);
    expect(((await sms.json()) as { code: number }).code).toBe(21610);
  });

  it("still opts out on an exact STOP keyword", async () => {
    const mock = await startMockServices({ seed: 11 });
    servers.push(mock);

    const triggered = await triggerInbound(mock, "+12125550913", " stop ");
    expect(triggered.optOut).toBe(true);

    const sms = await sendSms(mock, "+12125550913");
    expect(sms.status).toBe(400);
    expect(((await sms.json()) as { code: number }).code).toBe(21610);
  });
});
