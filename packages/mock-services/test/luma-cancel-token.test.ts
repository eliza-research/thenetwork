import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("luma event cancellation token", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 11, 18, 3, 15, 0) });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  const api = () => `${server.url}/events/luma/v1/events`;

  function post(path: string, body: unknown): Promise<Response> {
    return fetch(`${api()}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-luma-api-key": "test-luma" },
      body: JSON.stringify(body),
    });
  }

  async function createEvent(name: string): Promise<string> {
    const res = await post("/create", { name, start_at: "2026-12-20T18:00:00Z" });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { api_id: string };
    return body.api_id;
  }

  async function listedEventIds(): Promise<string[]> {
    const res = await fetch(`${api()}/list?pagination_limit=100`, { headers: { "x-luma-api-key": "test-luma" } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { entries: Array<{ event: { api_id: string } }> };
    return body.entries.map((entry) => entry.event.api_id);
  }

  it("refuses to cancel without a cancellation token and keeps the event", async () => {
    const eventId = await createEvent("Tokenless Cancel");
    const res = await post("/cancel", { event_id: eventId });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("invalid_cancellation_token");
    expect(await listedEventIds()).toContain(eventId);
  });

  it("refuses a token issued for another event", async () => {
    const eventId = await createEvent("Wrong Token Target");
    const otherId = await createEvent("Wrong Token Source");
    const request = await post("/cancel/request", { event_id: otherId });
    expect(request.status).toBe(200);
    const { cancellation_token: token } = (await request.json()) as { cancellation_token: string };

    const res = await post("/cancel", { event_id: eventId, cancellation_token: token });
    expect(res.status).toBe(400);
    expect(await listedEventIds()).toContain(eventId);
  });

  it("cancels with the token issued for the event, exactly once", async () => {
    const eventId = await createEvent("Token Cancel");
    const request = await post("/cancel/request", { event_id: eventId });
    expect(request.status).toBe(200);
    const { cancellation_token: token } = (await request.json()) as { cancellation_token: string };
    expect(token).toBeTruthy();

    const res = await post("/cancel", { event_id: eventId, cancellation_token: token, should_refund: true });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; status: string; should_refund: boolean };
    expect(body).toMatchObject({ ok: true, status: "cancelled", should_refund: true });
    expect(await listedEventIds()).not.toContain(eventId);

    const replay = await post("/cancel", { event_id: eventId, cancellation_token: token });
    expect(replay.status).toBe(400);
  });
});
