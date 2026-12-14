import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices } from "../src/index.ts";

type Mock = Awaited<ReturnType<typeof startMockServices>>;

const clock = new SimClock(Date.UTC(2026, 10, 1, 14));
let mock: Mock;
let baseUrl: string;

async function postJson(path: string, body: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function getJson(path: string) {
  const res = await fetch(`${baseUrl}${path}`);
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function meetupGuest() {
  const rsvp = await postJson("/events/meetup/rsvp", {
    eventId: "evt_nyc_meetup_01",
    fullName: "Meetup Member",
    email: "meetup-member@example.com",
  });
  expect(rsvp.status).toBe(201);
  const guest = rsvp.json.rsvp as { id: string; status: string };
  expect(guest.status).toBe("approved");
  return guest;
}

async function meetupGuestStatus(guestId: string) {
  const poll = await postJson("/events/meetup/gql", {
    query: "query PollEventRsvps { event { rsvps { edges { node { id status } } } } }",
    variables: { eventId: "evt_nyc_meetup_01" },
  });
  expect(poll.status).toBe(200);
  const data = poll.json.data as {
    event: { rsvps: { edges: Array<{ node: { id: string; status: string } }> } };
  };
  return data.event.rsvps.edges.find((edge) => edge.node.id === guestId)?.node.status;
}

describe("luma guest site scope", () => {
  beforeAll(async () => {
    mock = await startMockServices({ port: 0, clock });
    baseUrl = mock.url;
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await postJson("/_mock/reset", {});
  });

  test("update-status refuses a Meetup guest and leaves it approved", async () => {
    const guest = await meetupGuest();
    const update = await postJson("/events/luma/v1/events/guests/update-status", {
      event_api_id: "evt_nyc_meetup_01",
      guest_id: guest.id,
      status: "declined",
    });
    expect(update.status).toBe(404);
    expect(update.json.error).toBe("event_not_found");
    expect(await meetupGuestStatus(guest.id)).toBe("YES");
  });

  test("guests/get refuses a Meetup guest", async () => {
    const guest = await meetupGuest();
    const read = await getJson(
      `/events/luma/v1/events/guests/get?event_id=evt_nyc_meetup_01&id=${guest.id}`,
    );
    expect(read.status).toBe(404);
    expect(read.json.error).toBe("guest_not_found");
  });

  test("update-status refuses an unknown event", async () => {
    const update = await postJson("/events/luma/v1/events/guests/update-status", {
      event_api_id: "evt_does_not_exist",
      guest_id: "gst_does_not_exist",
      status: "declined",
    });
    expect(update.status).toBe(404);
    expect(update.json.error).toBe("event_not_found");
  });

  test("guests/get without an event id does not leak a Meetup guest", async () => {
    const guest = await meetupGuest();
    const byId = await getJson(`/events/luma/v1/events/guests/get?id=${guest.id}`);
    expect(byId.status).toBe(404);
    expect(byId.json.error).toBe("guest_not_found");
    const byEmail = await getJson(
      "/events/luma/v1/events/guests/get?id=meetup-member@example.com",
    );
    expect(byEmail.status).toBe(404);
    expect(byEmail.json.error).toBe("guest_not_found");
  });

  test("a real Luma guest still updates and reads back", async () => {
    const created = await postJson("/events/luma/v1/events/create", {
      name: "Scope Test Gathering",
      city: "nyc",
    });
    expect(created.status).toBe(201);
    const eventId = created.json.api_id as string;
    const rsvp = await postJson("/events/luma/v1/events/rsvp", {
      event_api_id: eventId,
      name: "Luma Guest",
      email: "luma-guest@example.com",
    });
    expect(rsvp.status).toBe(201);
    const guest = rsvp.json.guest as { id: string; status: string };
    expect(guest.status).toBe("pending_approval");
    const update = await postJson("/events/luma/v1/events/guests/update-status", {
      event_api_id: eventId,
      guest_id: guest.id,
      status: "approved",
    });
    expect(update.status).toBe(200);
    expect(update.json.approval_status).toBe("approved");
    const read = await getJson(
      `/events/luma/v1/events/guests/get?event_id=${eventId}&id=${guest.id}`,
    );
    expect(read.status).toBe(200);
    expect(read.json.approval_status).toBe("approved");
    for (const guestId of [guest.id, "luma-guest@example.com"]) {
      const query = "/events/luma/v1/events/guests/get?id=" + encodeURIComponent(guestId);
      expect((await getJson(query)).json.event_id).toBe(eventId);
      for (const scope of ["event_id=missing", "event_api_id=missing", "event_id=", "event_api_id="]) {
        const wrong = await getJson(query + "&" + scope);
        expect(wrong.status).toBe(404);
        expect(wrong.json.error).toBe("guest_not_found");
      }
    }
  });

  test("Luma cannot issue a cancellation or remove a Meetup event", async () => {
    const guest = await meetupGuest();
    for (const path of ["cancel/request", "cancel"]) {
      const result = await postJson("/events/luma/v1/events/" + path, { event_id: "evt_nyc_meetup_01" });
      expect(result.status).toBe(404);
    }
    expect(await meetupGuestStatus(guest.id)).toBe("YES");
  });

  test("Luma cancellation uses an unexpired token for the matching event", async () => {
    const create = await postJson("/events/luma/v1/events/create", { name: "Cancel me" });
    const event = { event_id: create.json.api_id };
    const cancel = "/events/luma/v1/events/cancel";
    const first = await postJson(cancel + "/request", event);
    expect(first.status).toBe(200);
    expect((await postJson(cancel, event)).status).toBe(400);
    clock.set(clock.now() + 15 * 60_000 + 1);
    expect((await postJson(cancel, first.json)).status).toBe(400);
    const fresh = await postJson(cancel + "/request", event);
    expect((await postJson(cancel, fresh.json)).status).toBe(200);
    expect((await postJson(cancel, fresh.json)).status).toBe(404);
  });
});
