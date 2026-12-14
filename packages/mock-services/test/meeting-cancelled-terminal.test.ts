import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("meeting cancelled terminal", () => {
  let mock: MockServicesServer;
  const startMs = Date.UTC(2026, 10, 18, 15, 0, 0);

  beforeAll(async () => {
    mock = await startMockServices({ seed: 42, startMs });
  });

  afterAll(async () => {
    await mock.stop();
  });

  beforeEach(async () => {
    await jsonRequest("POST", "/_mock/reset", { seed: 42, startMs });
  });

  async function jsonRequest(method: string, path: string, body?: unknown) {
    const response = await fetch(`${mock.url}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    return { status: response.status, data };
  }

  async function createMeeting(): Promise<string> {
    const { status, data } = await jsonRequest("POST", "/work-comms/meetings", {
      title: "Intro Chat",
      participants: ["alice@example.com"],
    });
    expect(status).toBe(201);
    return data.id ?? data.meetingId;
  }

  async function cancelMeeting(id: string) {
    const result = await jsonRequest("DELETE", `/work-comms/meetings/${id}`);
    expect(result.status).toBe(200);
    return result;
  }

  async function patchMeeting(id: string, body: unknown) {
    return jsonRequest("PATCH", `/work-comms/meetings/${id}`, body);
  }

  async function getMeeting(id: string) {
    const { status, data } = await jsonRequest("GET", `/work-comms/meetings/${id}`);
    expect(status).toBe(200);
    return data.meeting ?? data;
  }

  async function createCancelledMeeting(): Promise<string> {
    const id = await createMeeting();
    await cancelMeeting(id);
    expect((await getMeeting(id)).status).toBe("cancelled");
    return id;
  }

  it("refuses to reschedule a cancelled meeting via PATCH startAt", async () => {
    const id = await createCancelledMeeting();

    const result = await patchMeeting(id, { startAt: startMs + 24 * 60 * 60 * 1000 });

    expect(result.status).toBe(409);
    expect(result.data.error).toBe("meeting_cancelled");
    expect((await getMeeting(id)).status).toBe("cancelled");
  });

  it("refuses to revive a cancelled meeting via PATCH with an unparseable startTime", async () => {
    const id = await createCancelledMeeting();

    const result = await patchMeeting(id, { startTime: "not-a-date" });

    expect(result.status).toBe(409);
    expect(result.data.error).toBe("meeting_cancelled");
    expect((await getMeeting(id)).status).toBe("cancelled");
  });

  it("refuses to revive a cancelled meeting via PATCH status scheduled", async () => {
    const id = await createCancelledMeeting();

    const result = await patchMeeting(id, { status: "scheduled" });

    expect(result.status).toBe(409);
    expect(result.data.error).toBe("meeting_cancelled");
    expect((await getMeeting(id)).status).toBe("cancelled");
  });

  it("refuses an RSVP on a cancelled meeting", async () => {
    const id = await createCancelledMeeting();
    const before = await getMeeting(id);

    const result = await jsonRequest("POST", `/work-comms/meetings/${id}/rsvp`, {
      participant: "alice@example.com",
      status: "accepted",
    });

    expect(result.status).toBe(409);
    expect(result.data.error).toBe("meeting_cancelled");
    expect((await getMeeting(id)).rsvps).toEqual(before.rsvps);
  });

  it("allows re-applying cancelled via PATCH", async () => {
    const id = await createCancelledMeeting();

    const result = await patchMeeting(id, { status: "cancelled" });

    expect(result.status).toBe(200);
    expect((await getMeeting(id)).status).toBe("cancelled");
  });

  it("allows a no-op PATCH and a repeated DELETE on a cancelled meeting", async () => {
    const id = await createCancelledMeeting();

    const patched = await patchMeeting(id, {});
    expect(patched.status).toBe(200);

    const deleted = await jsonRequest("DELETE", `/work-comms/meetings/${id}`);
    expect(deleted.status).toBe(200);
    expect((await getMeeting(id)).status).toBe("cancelled");
  });
});
