import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type RsvpPayload = {
  ok: boolean;
  error?: string;
  meetingId?: string;
  participant?: string;
  status?: string;
  rsvps?: Record<string, string>;
};

type MeetingPayload = {
  id: string;
  rsvps?: Record<string, string>;
};

async function createMeeting(server: MockServicesServer): Promise<string> {
  const res = await fetch(`${server.url}/work-comms/meetings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Intro Chat", participants: ["alice@example.com"] }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function postRsvp(
  server: MockServicesServer,
  meetingId: string,
  body: Record<string, unknown>,
): Promise<{ status: number; json: RsvpPayload }> {
  const res = await fetch(`${server.url}/work-comms/meetings/${meetingId}/rsvp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as RsvpPayload };
}

async function getMeeting(server: MockServicesServer, meetingId: string): Promise<MeetingPayload> {
  const res = await fetch(`${server.url}/work-comms/meetings/${meetingId}`);
  expect(res.status).toBe(200);
  return (await res.json()) as MeetingPayload;
}

describe("work-comms meeting rsvp status validation", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  test("an unknown rsvp status is rejected instead of being recorded as accepted", async () => {
    const meetingId = await createMeeting(server);
    const bad = await postRsvp(server, meetingId, { participant: "alice@example.com", status: "banana" });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toBe("invalid_status");
    const meeting = await getMeeting(server, meetingId);
    expect(meeting.rsvps?.["alice@example.com"]).toBeUndefined();
  });

  test("accepted, declined and tentative are recorded, case-insensitively", async () => {
    const meetingId = await createMeeting(server);
    for (const [sent, stored] of [
      ["accepted", "accepted"],
      ["Declined", "declined"],
      ["TENTATIVE", "tentative"],
    ] as const) {
      const res = await postRsvp(server, meetingId, { participant: "alice@example.com", status: sent });
      expect(res.status).toBe(200);
      expect(res.json.status).toBe(stored);
    }
    const meeting = await getMeeting(server, meetingId);
    expect(meeting.rsvps?.["alice@example.com"]).toBe("tentative");
  });

  test("a missing status still defaults to accepted", async () => {
    const meetingId = await createMeeting(server);
    const res = await postRsvp(server, meetingId, { participant: "alice@example.com" });
    expect(res.status).toBe(200);
    expect(res.json.status).toBe("accepted");
  });
});
