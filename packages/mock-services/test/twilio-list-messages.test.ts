import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("Twilio list messages", () => {
  const servers: MockServicesServer[] = [];
  const accountSid = "ACtest";

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await s.stop(true);
    }
  });

  async function start() {
    const mock = await startMockServices({ seed: 11 });
    servers.push(mock);
    return mock;
  }

  async function sendSms(mock: MockServicesServer, to: string, from: string, body: string) {
    const res = await fetch(
      `${mock.url}/twilio/2010-04-01/Accounts/${accountSid}/Messages.json`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ To: to, From: from, Body: body }),
      },
    );
    expect(res.status).toBe(201);
    return (await res.json()) as { sid: string; to: string; from: string; body: string };
  }

  async function listMessages(mock: MockServicesServer, params: Record<string, string> = {}) {
    const query = new URLSearchParams(params);
    const res = await fetch(
      `${mock.url}/twilio/2010-04-01/Accounts/${accountSid}/Messages.json?${query.toString()}`,
    );
    expect(res.status).toBe(200);
    return (await res.json()) as {
      messages: Array<{ sid: string; to: string; from: string; body: string }>;
      page: number;
      page_size: number;
      first_page_uri: string;
      next_page_uri: string | null;
    };
  }

  it("honors To and From filters, newest first", async () => {
    const mock = await start();
    const first = await sendSms(mock, "+14155550101", "+14155550100", "First");
    await sendSms(mock, "+14155550102", "+14155550100", "Other");
    const third = await sendSms(mock, "+14155550101", "+14155550103", "Third");

    const byTo = await listMessages(mock, { To: "+14155550101" });
    expect(byTo.messages.map((m) => m.sid)).toEqual([third.sid, first.sid]);

    const byFrom = await listMessages(mock, { From: "+14155550103" });
    expect(byFrom.messages.map((m) => m.sid)).toEqual([third.sid]);

    const unknown = await listMessages(mock, { To: "+14155550999" });
    expect(unknown.messages).toEqual([]);
  });

  it("honors PageSize and Page paging", async () => {
    const mock = await start();
    const first = await sendSms(mock, "+14155550101", "+14155550100", "First");
    const second = await sendSms(mock, "+14155550101", "+14155550100", "Second");
    const third = await sendSms(mock, "+14155550101", "+14155550100", "Third");

    const page0 = await listMessages(mock, { PageSize: "2", Page: "0" });
    expect(page0.messages.map((m) => m.sid)).toEqual([third.sid, second.sid]);
    expect(page0.page).toBe(0);
    expect(page0.page_size).toBe(2);
    expect(page0.next_page_uri).toContain("Page=1");

    const page1 = await listMessages(mock, { PageSize: "2", Page: "1" });
    expect(page1.messages.map((m) => m.sid)).toEqual([first.sid]);
    expect(page1.page).toBe(1);
    expect(page1.next_page_uri).toBeNull();
  });
});
