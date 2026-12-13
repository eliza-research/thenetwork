import { describe, expect, test } from "vitest";
import { getCachedSearch, getVenue, listVenues, putCachedSearch } from "../src/venue-store.ts";
function stubPool() {
  const calls: unknown[][] = [];
  const pool = Object.assign(
    ((_strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push(values);
      return Promise.resolve([]);
    }) as never,
    { array: (v: unknown) => v },
  );
  return { pool, calls };
}
describe("venue lookup trimming", () => {
  test("padded id, filters and cache keys reach SQL trimmed", async () => {
    const { pool, calls } = stubPool();
    expect(await getVenue(pool as never, " v1 ")).toBeUndefined();
    expect(calls[0]).toEqual(["v1"]);
    await listVenues(pool as never, { city: " nyc ", neighborhood: " brooklyn ", category: " coffee_shop " } as never);
    expect(calls[1]).toContain("nyc");
    expect(calls[1]).toContain("brooklyn");
    expect(calls[1]).toContain("coffee_shop");
    expect(calls[1]).not.toContain(" nyc ");
    await getCachedSearch(pool as never, " search:nyc ", 1000);
    expect(calls[2]?.[0]).toBe("search:nyc");
    await putCachedSearch(pool as never, { cacheKey: " search:nyc ", provider: "p", city: " nyc ", payload: [], resultCount: 0, fetchedAt: 1000, expiresAt: 2000 } as never);
    expect(calls[3]?.[0]).toBe("search:nyc");
    expect(calls[3]?.[2]).toBe("nyc");
  });
});
