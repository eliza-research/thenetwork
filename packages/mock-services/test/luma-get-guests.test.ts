import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("luma get-guests", () => {
  let mock: MockServicesServer;
  let eventId: string;
  const headers = { "x-mock-session": "luma-get-guests", "content-type": "application/json" };

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
    const created = await fetch(`${mock.url}/ops/luma/public/v1/event/create`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Guest List Night" }),
    });
    expect(created.status).toBe(201);
    eventId = ((await created.json()) as any).api_id;
    expect(eventId).toBeTruthy();
    for (const guest of [
      { name: "Ada", email: "ada@example.com", approval_status: "approved" },
      { name: "Grace", email: "grace@example.com", approval_status: "approved" },
      { name: "Alan", email: "alan@example.com", approval_status: "waitlist" },
    ]) {
      const rsvp = await fetch(`${mock.url}/ops/luma/public/v1/event/rsvp`, {
        method: "POST",
        headers,
        body: JSON.stringify({ event_api_id: eventId, ...guest }),
      });
      expect(rsvp.status).toBe(201);
    }
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  async function getGuests(query = "") {
    const res = await fetch(`${mock.url}/ops/luma/public/v1/event/get-guests?event_api_id=${eventId}${query}`, { headers });
    const body = (await res.json()) as any;
    return { res, body };
  }

  it("lists all event guests in order", async () => {
    const { res, body } = await getGuests();
    expect(res.status).toBe(200);
    expect(body.has_more).toBe(false);
    expect(body.entries.map((e: any) => e.user_name)).toEqual(["Ada", "Grace", "Alan"]);
    expect(body.entries.map((e: any) => e.approval_status)).toEqual(["approved", "approved", "waitlist"]);
  });

  it("paginates with pagination_limit and pagination_cursor", async () => {
    const first = await getGuests("&pagination_limit=2");
    expect(first.res.status).toBe(200);
    expect(first.body.entries.map((e: any) => e.user_name)).toEqual(["Ada", "Grace"]);
    expect(first.body.has_more).toBe(true);
    expect(first.body.next_cursor).toBeTruthy();
    const second = await getGuests(`&pagination_limit=2&pagination_cursor=${first.body.next_cursor}`);
    expect(second.body.entries.map((e: any) => e.user_name)).toEqual(["Alan"]);
    expect(second.body.has_more).toBe(false);
  });

  it("filters by approval_status", async () => {
    const { res, body } = await getGuests("&approval_status=waitlist");
    expect(res.status).toBe(200);
    expect(body.entries.map((e: any) => e.user_name)).toEqual(["Alan"]);
  });

  it("returns 404 for an unknown event", async () => {
    const res = await fetch(`${mock.url}/ops/luma/public/v1/event/get-guests?event_api_id=evt-nope`, { headers });
    expect(res.status).toBe(404);
  });
});
