import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

describe("luma cancellation token expiry", () => {
  let mock: MockServicesServer;
  let clock: SimClock;
  const startMs = Date.UTC(2026, 10, 1, 14, 0, 0);

  beforeAll(async () => {
    clock = new SimClock(startMs);
    mock = await startMockServices({ port: 0, clock, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("rejects an expired cancellation token and accepts a fresh one", async () => {
    const created = await jsonPost(`${mock.url}/events/luma/v1/events/create`, {
      name: "Expiry check",
      city: "nyc",
    });
    expect(created.status).toBe(201);
    const eventId = created.json.api_id as string;

    const requested = await jsonPost(`${mock.url}/events/luma/v1/events/cancel/request`, {
      event_id: eventId,
    });
    expect(requested.status).toBe(200);
    const staleToken = requested.json.cancellation_token as string;
    expect(Date.parse(requested.json.expires_at as string)).toBe(clock.now() + 15 * 60_000);

    clock.advance(16 * 60_000);
    const expired = await jsonPost(`${mock.url}/events/luma/v1/events/cancel`, {
      event_id: eventId,
      cancellation_token: staleToken,
    });
    expect(expired.status).toBe(400);
    expect(expired.json.error).toBe("invalid_cancellation_token");

    const fresh = await jsonPost(`${mock.url}/events/luma/v1/events/cancel/request`, {
      event_id: eventId,
    });
    const cancelled = await jsonPost(`${mock.url}/events/luma/v1/events/cancel`, {
      event_id: eventId,
      cancellation_token: fresh.json.cancellation_token,
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.json.status).toBe("cancelled");
  });
});
