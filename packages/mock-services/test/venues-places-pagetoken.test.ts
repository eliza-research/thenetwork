import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type PlacesPayload = {
  places: Array<{ id: string }>;
  nextPageToken?: string;
};

async function callPlaces(
  server: MockServicesServer,
  session: string,
  endpoint: "searchNearby" | "searchText",
  body: Record<string, unknown>,
): Promise<PlacesPayload> {
  const res = await fetch(`${server.url}/google/places/v1/places:${endpoint}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-mock-session": session,
      "x-goog-api-key": "twin-key",
      "x-goog-fieldmask": "places.id,places.displayName,places.businessStatus",
    },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as PlacesPayload;
}

async function walkAllPages(
  server: MockServicesServer,
  session: string,
  endpoint: "searchNearby" | "searchText",
  body: Record<string, unknown>,
): Promise<string[]> {
  const ids: string[] = [];
  let pageToken: string | undefined;
  for (let step = 0; step < 10; step++) {
    const page = await callPlaces(server, session, endpoint, { ...body, ...(pageToken ? { pageToken } : {}) });
    expect(page.places.length).toBeGreaterThan(0);
    ids.push(...page.places.map((p) => p.id));
    if (!page.nextPageToken) return ids;
    pageToken = page.nextPageToken;
  }
  throw new Error("pagination did not terminate");
}

describe("Google Places twin pageToken pagination", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  test("searchText pages past 20 results and stops emitting a token on the last page", async () => {
    const session = "venues-places-pagetoken";
    const seedRes = await fetch(`${server.url}/_mock/seed`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mock-session": session },
      body: JSON.stringify({ profile: "default", cities: ["nyc", "sf", "la"] }),
    });
    expect(seedRes.status).toBe(200);

    const first = await callPlaces(server, session, "searchText", { textQuery: "", pageSize: 20 });
    expect(first.places).toHaveLength(20);
    expect(first.nextPageToken).toBe("page_20");

    const all = await walkAllPages(server, session, "searchText", { textQuery: "", pageSize: 20 });
    expect(all.length).toBeGreaterThan(20);
    expect(new Set(all).size).toBe(all.length);
  });

  test("searchNearby pages past 20 results with a wide radius", async () => {
    const session = "venues-places-pagetoken";
    const body = {
      locationRestriction: { circle: { center: { latitude: 39.0, longitude: -98.0 }, radius: 5_000_000 } },
      maxResultCount: 20,
    };
    const first = await callPlaces(server, session, "searchNearby", body);
    expect(first.places).toHaveLength(20);
    expect(first.nextPageToken).toBe("page_20");

    const all = await walkAllPages(server, session, "searchNearby", body);
    expect(all.length).toBeGreaterThan(20);
    expect(new Set(all).size).toBe(all.length);
  });

  test("an unknown pageToken starts from the first page", async () => {
    const session = "venues-places-pagetoken";
    const page1 = await callPlaces(server, session, "searchText", { textQuery: "", pageSize: 20 });
    const bogus = await callPlaces(server, session, "searchText", {
      textQuery: "",
      pageSize: 20,
      pageToken: "not-a-token",
    });
    expect(bogus.places.map((p) => p.id)).toEqual(page1.places.map((p) => p.id));
    expect(bogus.nextPageToken).toBe(page1.nextPageToken);
  });
});
