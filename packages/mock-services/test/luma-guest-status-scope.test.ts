import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("luma guest update-status scoping", () => {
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

  async function guestStatus(eventId: string, guestId: string) {
    const res = await fetch(
      `${mock.url}/events/luma/v1/events/guests/get?event_api_id=${eventId}&id=${guestId}`,
    );
    const json = (await res.json()) as Record<string, unknown>;
    return json.approval_status as string;
  }

  it("refuses invalid statuses and non-Luma events, and still updates a real Luma guest", async () => {
    const created = await post("/events/luma/v1/events/create", {
      name: "Scoped Guest Gathering",
      city: "nyc",
    });
    expect(created.status).toBe(201);
    const eventId = created.json.api_id as string;

    const rsvp = await post("/events/luma/v1/events/rsvp", {
      event_api_id: eventId,
      name: "Guest Member",
      email: "guest@example.test",
    });
    expect(rsvp.status).toBe(201);
    const guestId = (rsvp.json.guest as Record<string, unknown>).id as string;
    expect(await guestStatus(eventId, guestId)).toBe("pending_approval");

    const invalid = await post("/events/luma/v1/events/guests/update-status", {
      event_api_id: eventId,
      guest_id: guestId,
      status: "banana",
    });
    expect(invalid.status).toBe(400);
    expect(await guestStatus(eventId, guestId)).toBe("pending_approval");

    const meetupRsvp = await post("/events/meetup/rsvp", {
      eventId: "evt_nyc_meetup_01",
      fullName: "Meetup Member",
      email: "meetup@example.test",
    });
    expect(meetupRsvp.status).toBe(201);
    const meetupGuestId = (meetupRsvp.json.rsvp as Record<string, unknown>).id as string;

    const crossSite = await post("/events/luma/v1/events/guests/update-status", {
      event_api_id: "evt_nyc_meetup_01",
      guest_id: meetupGuestId,
      status: "declined",
    });
    expect(crossSite.status).toBe(404);
    expect(await guestStatus("evt_nyc_meetup_01", meetupGuestId)).toBe("approved");

    const approved = await post("/events/luma/v1/events/guests/update-status", {
      event_api_id: eventId,
      guest_id: guestId,
      status: "approved",
    });
    expect(approved.status).toBe(200);
    expect(approved.json.approval_status).toBe("approved");
    expect(await guestStatus(eventId, guestId)).toBe("approved");

    const waitlisted = await post("/events/luma/v1/events/guests/update-status", {
      event_api_id: eventId,
      guest_id: guestId,
      status: "waitlist",
    });
    expect(waitlisted.status).toBe(200);
    expect(await guestStatus(eventId, guestId)).toBe("waitlist");
  });
});
