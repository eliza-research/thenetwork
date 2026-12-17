import { describe, expect, test } from "vitest";
import { handleEventsRequest } from "../src/services/events.ts";

async function createEvent(city: string) {
  let seq = 0;
  const ctx = {
    registry: {
      clock: { now: () => 1_700_000_000_000 },
      nextId: () => `evt_${++seq}`,
    },
    state: {
      sessionId: "test-session",
      seed: 7,
      startMs: 1_700_000_000_000,
      opsRecords: new Map(),
      livingWorld: { isEnabled: () => false },
    },
    chaos: {
      checkRateLimit: () => ({
        result: { allowed: true, limit: 120, remaining: 119, retryAfterSec: 0, resetAtSec: 0 },
        chaosRuleId: undefined,
      }),
    },
    webhooks: {},
    baseUrl: "http://mock.local",
  };
  const req = new Request("http://mock.local/events/luma/v1/events/create", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Gathering", city }),
  });
  const result = await handleEventsRequest(ctx as never, req, new URL(req.url));
  expect(result?.response.status).toBe(201);
  const body = (await result!.response.json()) as {
    event: { timezone: string; geo_address_info: { city: string } };
  };
  return body.event;
}

describe("events twin city normalisation", () => {
  test('"Chicago, IL" creates a Chicago event, not the New York default', async () => {
    const event = await createEvent("Chicago, IL");
    expect(event.geo_address_info.city).toBe("Chicago");
    expect(event.timezone).toBe("America/Chicago");
  });

  test('"Miami, FL" creates a Miami event, not the New York default', async () => {
    const event = await createEvent("Miami, FL");
    expect(event.geo_address_info.city).toBe("Miami");
    expect(event.timezone).toBe("America/New_York");
  });
});
