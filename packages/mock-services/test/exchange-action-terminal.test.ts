import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

async function jsonPost(url: string, body: Record<string, unknown> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

describe("exchange action update site and terminal-state guards", () => {
  let mock: MockServicesServer;
  const startMs = Date.UTC(2026, 10, 1, 14, 0, 0);

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, clock: new SimClock(startMs), seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await jsonPost(`${mock.url}/_mock/reset`, { seed: 42, startMs });
  });

  async function createBooking(): Promise<string> {
    const created = await jsonPost(`${mock.url}/exchange/peerspace/v1/bookings`, {
      spaceId: "space_1",
      name: "Host",
    });
    expect(created.status).toBe(201);
    return created.json.booking.id as string;
  }

  it("does not resurrect a cancelled booking on a later accept", async () => {
    const id = await createBooking();
    const cancelled = await jsonPost(`${mock.url}/exchange/peerspace/v1/bookings/${id}/cancel`);
    expect(cancelled.status).toBe(200);
    expect(cancelled.json.status).toBe("cancelled");

    const accepted = await jsonPost(`${mock.url}/exchange/peerspace/v1/bookings/${id}/accept`);
    expect(accepted.status).toBe(409);
    expect(accepted.json.status).toBe("cancelled");
  });

  it("does not mutate a cancelled booking through the reply path", async () => {
    const id = await createBooking();
    const replied = await jsonPost(`${mock.url}/exchange/peerspace/v1/bookings/${id}/reply`, {
      message: "See you there",
    });
    expect(replied.status).toBe(200);
    expect(replied.json.action.replyText).toBe("See you there");

    const cancelled = await jsonPost(`${mock.url}/exchange/peerspace/v1/bookings/${id}/cancel`);
    expect(cancelled.status).toBe(200);

    const lateReply = await jsonPost(`${mock.url}/exchange/peerspace/v1/bookings/${id}/reply`, {
      message: "Actually, never mind",
    });
    expect(lateReply.status).toBe(409);
    expect(lateReply.json.error).toBe("action_terminal");

    const patchRes = await fetch(`${mock.url}/exchange/peerspace/v1/bookings/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "cancelled", replyText: "patched" }),
    });
    expect(patchRes.status).toBe(409);
  });

  it("does not update an action through another site's route", async () => {
    const id = await createBooking();
    const wrongSite = await jsonPost(`${mock.url}/exchange/zillow/v1/bookings/${id}/accept`);
    expect(wrongSite.status).toBe(404);

    const rightSite = await jsonPost(`${mock.url}/exchange/peerspace/v1/bookings/${id}/accept`);
    expect(rightSite.status).toBe(200);
    expect(rightSite.json.status).toBe("accepted");
  });
});
