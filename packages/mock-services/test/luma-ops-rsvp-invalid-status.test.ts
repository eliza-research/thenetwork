import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

let server: MockServicesServer;

async function postJson(path: string, body: unknown) {
  const res = await fetch(`${server.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, any>;
  return { res, json };
}

async function createEvent(): Promise<string> {
  const { res, json } = await postJson("/ops/luma/public/v1/event/create", {
    name: "RSVP Status Probe",
    city: "nyc",
  });
  expect([200, 201]).toContain(res.status);
  const apiId = json.api_id ?? json.event?.api_id;
  expect(typeof apiId).toBe("string");
  return apiId as string;
}

async function getGuest(eventId: string, email: string) {
  const res = await fetch(
    `${server.url}/events/luma/v1/events/guests/get?event_id=${encodeURIComponent(eventId)}&id=${encodeURIComponent(email)}`,
    { headers: { "x-luma-api-key": "test-luma" } },
  );
  const json = (await res.json()) as Record<string, any>;
  return { res, json };
}

describe("luma ops rsvp approval_status validation", () => {
  beforeAll(async () => {
    server = await startMockServices({
      port: 0,
      seed: 42,
      startMs: Date.UTC(2026, 10, 1, 14, 0, 0),
    });
  });

  afterAll(async () => {
    await server.stop(true);
  });

  beforeEach(async () => {
    const res = await fetch(`${server.url}/_mock/reset`, { method: "POST" });
    expect(res.ok).toBe(true);
  });

  test("rejects an unknown approval_status and does not record the guest", async () => {
    const eventId = await createEvent();
    const { res, json } = await postJson("/ops/luma/public/v1/event/rsvp", {
      event_api_id: eventId,
      email: "banana@example.test",
      name: "Banana Guest",
      approval_status: "banana",
    });
    expect(res.status).toBe(400);
    expect(json).toEqual({ error: "invalid_status", status: "banana" });

    const guest = await getGuest(eventId, "banana@example.test");
    expect(guest.res.status).toBe(404);
  });

  test("accepts waitlist, declined and pending_approval", async () => {
    const eventId = await createEvent();
    for (const status of ["waitlist", "declined", "pending_approval"]) {
      const email = `${status}@example.test`;
      const { res, json } = await postJson("/ops/luma/public/v1/event/rsvp", {
        event_api_id: eventId,
        email,
        name: "Status Guest",
        approval_status: status,
      });
      expect(res.status).toBe(200);
      expect(json.ok).toBe(true);

      const guest = await getGuest(eventId, email);
      expect(guest.res.status).toBe(200);
      expect(guest.json.approval_status).toBe(status);
    }
  });

  test("defaults a missing approval_status to approved", async () => {
    const eventId = await createEvent();
    const { res, json } = await postJson("/ops/luma/public/v1/event/rsvp", {
      event_api_id: eventId,
      email: "default@example.test",
      name: "Default Guest",
    });
    expect(res.status).toBe(200);
    expect(json.ok).toBe(true);

    const guest = await getGuest(eventId, "default@example.test");
    expect(guest.res.status).toBe(200);
    expect(guest.json.approval_status).toBe("approved");
  });
});
