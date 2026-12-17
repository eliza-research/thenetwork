import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startMockServices, type MockServicesServer } from "../src/index.ts";

interface OrgEvents {
  readonly pagination: {
    readonly object_count: number;
    readonly page_number: number;
    readonly page_size: number;
    readonly page_count: number;
    readonly continuation?: string;
    readonly has_more_items: boolean;
  };
  readonly events: ReadonlyArray<{ readonly id: string }>;
}

async function listOrgEvents(
  server: MockServicesServer,
  session: string,
  query: string,
): Promise<OrgEvents> {
  const response = await fetch(
    `${server.url}/events/eventbrite/v3/organizations/org-nyc-1/events${query}`,
    { headers: { "x-mock-session": session } },
  );
  expect(response.status).toBe(200);
  return (await response.json()) as OrgEvents;
}

describe("Eventbrite organization events pagination", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42 });
  });

  afterAll(async () => {
    await server.close();
  });

  it("honors page_size and returns a continuation", async () => {
    const session = `eventbrite-pagination-${Date.now()}`;
    const first = await listOrgEvents(server, session, "?page_size=2");
    expect(first.events).toHaveLength(2);
    expect(first.pagination.object_count).toBe(3);
    expect(first.pagination.page_number).toBe(1);
    expect(first.pagination.page_size).toBe(2);
    expect(first.pagination.page_count).toBe(2);
    expect(first.pagination.has_more_items).toBe(true);
    expect(first.pagination.continuation).toBeTruthy();
  });

  it("walks the continuation to the remaining events exactly once", async () => {
    const session = `eventbrite-pagination-walk-${Date.now()}`;
    const first = await listOrgEvents(server, session, "?page_size=2");
    const second = await listOrgEvents(
      server,
      session,
      `?page_size=2&continuation=${encodeURIComponent(first.pagination.continuation ?? "")}`,
    );
    expect(second.events).toHaveLength(1);
    expect(second.pagination.page_number).toBe(2);
    expect(second.pagination.has_more_items).toBe(false);
    const ids = [...first.events, ...second.events].map((event) => event.id);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
  });

  it("defaults to all events with page_size 50", async () => {
    const session = `eventbrite-pagination-default-${Date.now()}`;
    const all = await listOrgEvents(server, session, "");
    expect(all.events).toHaveLength(3);
    expect(all.pagination).toEqual({
      object_count: 3,
      page_number: 1,
      page_size: 50,
      page_count: 1,
      has_more_items: false,
    });
  });
});
