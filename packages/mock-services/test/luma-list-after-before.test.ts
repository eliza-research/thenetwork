import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type LumaListPayload = {
  entries: Array<{ api_id: string; event: { start_at: string } }>;
  has_more: boolean;
};

async function listLuma(
  server: MockServicesServer,
  session: string,
  query: string,
): Promise<LumaListPayload> {
  const res = await fetch(`${server.url}/events/luma/v1/calendars/events/list${query}`, {
    headers: { "x-mock-session": session },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as LumaListPayload;
}

describe("luma twin list-events after/before window", () => {
  let server: MockServicesServer;
  const session = "luma-list-after-before";

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
    const seedRes = await fetch(`${server.url}/_mock/seed`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mock-session": session },
      body: JSON.stringify({ profile: "default", cities: ["nyc", "sf", "la", "chicago", "miami"] }),
    });
    expect(seedRes.status).toBe(200);
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  test("after past the latest start_at and before the earliest return no events", async () => {
    const baseline = await listLuma(server, session, "?pagination_limit=100");
    expect(baseline.entries.length).toBeGreaterThan(0);
    const starts = baseline.entries.map((e) => Date.parse(e.event.start_at));
    const latest = new Date(Math.max(...starts) + 1000).toISOString();
    const earliest = new Date(Math.min(...starts) - 1000).toISOString();

    const after = await listLuma(
      server,
      session,
      `?pagination_limit=100&after=${encodeURIComponent(latest)}`,
    );
    expect(after.entries).toEqual([]);

    const before = await listLuma(
      server,
      session,
      `?pagination_limit=100&before=${encodeURIComponent(earliest)}`,
    );
    expect(before.entries).toEqual([]);
  });

  test("a window covering every start_at keeps the baseline events", async () => {
    const baseline = await listLuma(server, session, "?pagination_limit=100");
    const starts = baseline.entries.map((e) => Date.parse(e.event.start_at));
    const after = new Date(Math.min(...starts) - 1000).toISOString();
    const before = new Date(Math.max(...starts) + 1000).toISOString();

    const windowed = await listLuma(
      server,
      session,
      `?pagination_limit=100&after=${encodeURIComponent(after)}&before=${encodeURIComponent(before)}`,
    );
    expect(windowed.entries.map((e) => e.api_id)).toEqual(
      baseline.entries.map((e) => e.api_id),
    );
  });
});
