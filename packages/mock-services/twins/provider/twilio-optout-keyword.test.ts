import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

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

  async function sendSms(mock: MockServicesServer, to: string) {
    return fetch(`${mock.url}/twilio/2010-04-01/Accounts/ACmock/Messages.json`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ To: to, From: "+14155550100", Body: "Follow up" }).toString(),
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
