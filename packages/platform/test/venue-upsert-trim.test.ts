import { describe, expect, test } from "vitest";
import { putCachedSearch, upsertVenues } from "../src/venue-store.ts";
describe("venue upsert trimming", () => {
  test("padded venue fields and cache provider reach SQL trimmed, padded ids dedupe", async () => {
    const calls: unknown[][] = [];
    const row = { id: "v1", name: "Bar", city: "nyc", neighborhood: "SoHo", address: "", lat: 0, lon: 0, category: "bar", price_tier: 1, age_min: 21, walk_in_group_capacity: 4, noise_level: "lively", arrival_landmark: "", hours: [], hobbies: [], cuisine_tags: [], source: "listing", status: "active" };
    const sql = Object.assign((_s: TemplateStringsArray, ...values: unknown[]) => { calls.push(values); return Promise.resolve([row]); },
      { json: (v: unknown) => v, array: (v: unknown) => v, begin: async (fn: (tx: unknown) => Promise<unknown>) => fn(sql) }) as never;
    const venue = { id: " v1 ", public: true, city: " nyc ", neighborhood: " SoHo ", name: " Bar ", address: " 1 Main St ", category: " bar ", source: " listing ", arrivalLandmark: " corner ", hobbies: [" hiking ", "hiking", ""], cuisineTags: [" thai ", "thai"], lat: 0, lng: 0, priceTier: 1, noiseLevel: "lively", walkInGroupCapacity: 4, status: "active", lastVerifiedAt: 1 } as never;
    const saved = await upsertVenues(sql, [venue, { ...(venue as object), id: "v1" } as never]);
    expect(saved).toHaveLength(1);
    await putCachedSearch(sql, { cacheKey: " k1 ", provider: " google_places ", city: " nyc ", payload: [], resultCount: 0, fetchedAt: 1, expiresAt: 2 } as never);
    const flat = JSON.stringify(calls);
    expect(flat).not.toContain(" v1 ");
    expect(flat).not.toContain(" hiking ");
    expect(flat).toContain("google_places");
    expect(flat).not.toContain(" google_places ");
  });
});
