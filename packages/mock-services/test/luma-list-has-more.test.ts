import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type LumaListPayload = {
  entries: Array<{ api_id: string; event: { api_id: string; name: string } }>;
  has_more: boolean;
  next_cursor?: string;
};

async function callLumaList(
  server: MockServicesServer,
  session: string,
  query: string,
): Promise<LumaListPayload> {
  const res = await fetch(`${server.url}/events/luma/v1/calendar/list-events${query}`, {
    headers: { "x-mock-session": session },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as LumaListPayload;
}

describe("luma twin list-events pagination", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  test("has_more is true when the limit truncates the list and the cursor pages past it", async () => {
    const session = "luma-list-has-more";
    const headers = { "content-type": "application/json", "x-mock-session": session };
    const seedRes = await fetch(`${server.url}/_mock/seed`, {
      method: "POST",
      headers,
      body: JSON.stringify({ profile: "default", cities: ["nyc", "sf", "la", "chicago", "miami"] }),
    });
    expect(seedRes.status).toBe(200);

    const full = await callLumaList(server, session, "");
    expect(full.entries.length).toBeGreaterThan(2);
    expect(full.has_more).toBe(false);

    const first = await callLumaList(server, session, "?pagination_limit=2");
    expect(first.entries).toHaveLength(2);
    expect(first.has_more).toBe(true);
    expect(first.next_cursor).toBe("cursor_2");

    const second = await callLumaList(server, session, "?pagination_limit=2&pagination_cursor=cursor_2");
    expect(second.entries).toHaveLength(2);
    expect(second.has_more).toBe(true);
    expect(second.next_cursor).toBe("cursor_4");
    const firstIds = new Set(first.entries.map((e) => e.api_id));
    expect(second.entries.every((e) => !firstIds.has(e.api_id))).toBe(true);

    const seen = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await callLumaList(
        server,
        session,
        cursor ? `?pagination_limit=2&pagination_cursor=${cursor}` : "?pagination_limit=2",
      );
      for (const entry of page.entries) seen.add(entry.api_id);
      cursor = page.next_cursor;
      pages += 1;
      expect(pages).toBeLessThan(20);
    } while (cursor);
    expect([...seen].sort()).toEqual(full.entries.map((e) => e.api_id).sort());
  });

  test("an unknown cursor restarts from the first page", async () => {
    const session = "luma-list-has-more-unknown-cursor";
    const headers = { "content-type": "application/json", "x-mock-session": session };
    const seedRes = await fetch(`${server.url}/_mock/seed`, {
      method: "POST",
      headers,
      body: JSON.stringify({ profile: "default", cities: ["nyc", "sf", "la", "chicago", "miami"] }),
    });
    expect(seedRes.status).toBe(200);

    const first = await callLumaList(server, session, "?pagination_limit=2");
    const unknown = await callLumaList(server, session, "?pagination_limit=2&pagination_cursor=bogus");
    expect(unknown.entries.map((e) => e.api_id)).toEqual(first.entries.map((e) => e.api_id));
    expect(unknown.has_more).toBe(true);
  });
});
