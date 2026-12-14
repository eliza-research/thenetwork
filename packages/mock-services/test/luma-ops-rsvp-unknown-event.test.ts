import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

async function jsonPost(
  url: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

describe("luma ops rsvp refuses an unknown or non-luma event", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42, startMs: START_MS });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await jsonPost(`${mock.url}/_mock/reset`, { seed: 42, startMs: START_MS });
  });

  async function createEvent(): Promise<string> {
    const created = await jsonPost(`${mock.url}/ops/luma/public/v1/event/create`, {
      name: "RSVP Unknown Event Probe",
      city: "nyc",
    });
    expect(created.status).toBe(200);
    return created.json.api_id as string;
  }

  async function postRsvp(body: Record<string, unknown>) {
    return jsonPost(`${mock.url}/ops/luma/public/v1/event/rsvp`, body);
  }

  async function guestStatus(eventId: string, email: string) {
    const res = await fetch(
      `${mock.url}/events/luma/v1/events/guests/get?event_id=${encodeURIComponent(eventId)}&id=${encodeURIComponent(email)}`,
      { headers: { "x-luma-api-key": "test-luma" } },
    );
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  }

  async function createMeetupGuest() {
    const created = await jsonPost(
      `${mock.url}/events/meetup/rsvp`,
      { eventId: "evt_nyc_meetup_01", fullName: "Alex Rivera", email: "alex@example.test" },
      { authorization: "Bearer test" },
    );
    expect(created.status).toBe(201);
    expect(created.json.rsvp.status).toBe("approved");
    return created.json.rsvp;
  }

  async function meetupGuestStatus(guestId: string) {
    const res = await jsonPost(`${mock.url}/events/meetup/gql-ext`, {
      operationName: "PollEventRsvps",
      query:
        "query PollEventRsvps($id: ID!) { event(id: $id) { rsvps { edges { node { id status } } } } }",
      variables: { id: "evt_nyc_meetup_01" },
    });
    const edges = res.json.data.event.rsvps.edges as Array<{
      node: { id: string; status: string };
    }>;
    return edges.find((edge) => edge.node.id === guestId)?.node.status;
  }

  it("404s an rsvp for a missing event and records no guest", async () => {
    const rsvp = await postRsvp({
      event_api_id: "evt_missing_luma",
      name: "Missing Guest",
      email: "missing@example.test",
    });
    expect(rsvp.status).toBe(404);
    expect(rsvp.json).toEqual({ error: "event_not_found" });
    const guest = await guestStatus("evt_missing_luma", "missing@example.test");
    expect(guest.status).toBe(404);
  });

  it("404s an rsvp for a meetup event and leaves its guest list alone", async () => {
    const meetupGuest = await createMeetupGuest();
    const rsvp = await postRsvp({
      event_api_id: "evt_nyc_meetup_01",
      name: "Intruder Guest",
      email: "intruder@example.test",
    });
    expect(rsvp.status).toBe(404);
    expect(rsvp.json).toEqual({ error: "event_not_found" });
    expect(await meetupGuestStatus(meetupGuest.id)).toBe("YES");
  });

  it("404s an rsvp with no event id", async () => {
    const rsvp = await postRsvp({ name: "Idless Guest", email: "idless@example.test" });
    expect(rsvp.status).toBe(404);
    expect(rsvp.json).toEqual({ error: "event_not_found" });
  });

  it("still accepts an rsvp for a real luma event", async () => {
    const eventId = await createEvent();
    const rsvp = await postRsvp({
      event_api_id: eventId,
      name: "Real Guest",
      email: "real@example.test",
    });
    expect(rsvp.status).toBe(200);
    expect(rsvp.json.ok).toBe(true);
    expect(rsvp.json.persisted).toBe(true);
    const guest = await guestStatus(eventId, "real@example.test");
    expect(guest.status).toBe(200);
    expect(guest.json.approval_status).toBe("approved");
  });
});
