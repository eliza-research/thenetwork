import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type EventbritePayload = {
  pagination: { object_count: number };
  events: Array<{ id: string; status?: string }>;
};

async function listOrgEvents(
  server: MockServicesServer,
  session: string,
  query: string,
): Promise<EventbritePayload> {
  const res = await fetch(
    `${server.url}/events/eventbrite/v3/organizations/org-nyc-1/events${query}`,
    { headers: { "x-mock-session": session } },
  );
  expect(res.status).toBe(200);
  return (await res.json()) as EventbritePayload;
}

describe("eventbrite twin organization events status filter", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  test("status filters the live seeded events instead of being ignored", async () => {
    const session = "eventbrite-org-events-status";
    const seedRes = await fetch(`${server.url}/_mock/seed`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mock-session": session },
      body: JSON.stringify({ profile: "default", cities: ["nyc"] }),
    });
    expect(seedRes.status).toBe(200);

    const live = await listOrgEvents(server, session, "?status=live&expand=venue");
    expect(live.events.map((e) => e.id)).toEqual(["evt_nyc_eb_01", "evt_nyc_eb_02", "evt_nyc_eb_03"]);
    expect(live.events.every((e) => e.status === "live")).toBe(true);
    expect(live.pagination.object_count).toBe(3);

    const draft = await listOrgEvents(server, session, "?status=draft");
    expect(draft.events).toEqual([]);
    expect(draft.pagination.object_count).toBe(0);

    const canceled = await listOrgEvents(server, session, "?status=canceled");
    expect(canceled.events).toEqual([]);

    const mixed = await listOrgEvents(server, session, "?status=draft,live");
    expect(mixed.events.map((e) => e.id)).toEqual(live.events.map((e) => e.id));

    const unfiltered = await listOrgEvents(server, session, "");
    expect(unfiltered.events.map((e) => e.id)).toEqual(live.events.map((e) => e.id));
  });
});
