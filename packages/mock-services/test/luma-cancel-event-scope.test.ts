import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("luma cancel event scoping", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({
      port: 0,
      clock: new SimClock(Date.UTC(2026, 10, 1, 14, 0, 0)),
      seed: 42,
    });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  async function post(path: string, body: Record<string, unknown>) {
    const res = await fetch(`${mock.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  async function meetupEventExists(eventId: string) {
    const { json } = await post("/events/meetup/gql", {
      query: "query PollEventRsvps($eventId: ID!) { event(id: $eventId) { id } }",
      variables: { eventId },
    });
    const data = json.data as { event: { id: string } | null };
    return data.event?.id === eventId;
  }

  it("refuses to cancel an unknown or non-Luma event, and still cancels a real Luma event", async () => {
    const unknownRequest = await post("/events/luma/v1/events/cancel/request", {
      event_id: "evt_missing_luma",
    });
    expect(unknownRequest.status).toBe(404);

    const unknownCancel = await post("/events/luma/v1/events/cancel", {
      event_id: "evt_missing_luma",
    });
    expect(unknownCancel.status).toBe(404);

    expect(await meetupEventExists("evt_nyc_meetup_01")).toBe(true);
    const crossSiteCancel = await post("/events/luma/v1/events/cancel", {
      event_id: "evt_nyc_meetup_01",
    });
    expect(crossSiteCancel.status).toBe(404);
    expect(await meetupEventExists("evt_nyc_meetup_01")).toBe(true);

    const created = await post("/events/luma/v1/events/create", {
      name: "Scoped Cancel Gathering",
      city: "nyc",
    });
    expect(created.status).toBe(201);
    const eventId = created.json.api_id as string;
    expect(eventId).toBeTruthy();

    const tokenRequest = await post("/events/luma/v1/events/cancel/request", {
      event_id: eventId,
    });
    expect(tokenRequest.status).toBe(200);
    const token = tokenRequest.json.cancellation_token as string;
    expect(token).toBeTruthy();

    const cancelled = await post("/events/luma/v1/events/cancel", {
      event_id: eventId,
      cancellation_token: token,
      should_refund: false,
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.json.status).toBe("cancelled");

    const repeatCancel = await post("/events/luma/v1/events/cancel", {
      event_id: eventId,
    });
    expect(repeatCancel.status).toBe(404);

    const second = await post("/events/luma/v1/events/create", {
      name: "Tokenless Cancel Gathering",
      city: "nyc",
    });
    expect(second.status).toBe(201);
    const tokenlessCancel = await post("/events/luma/v1/events/cancel", {
      event_id: second.json.api_id as string,
    });
    expect(tokenlessCancel.status).toBe(200);
    expect(tokenlessCancel.json.status).toBe("cancelled");
  });
});
