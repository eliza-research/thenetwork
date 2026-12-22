import { describe, expect, test } from "vitest";
import { purgeExpiredExternalRecCache } from "../service/fallback.ts";

// CompositeExternalRecProvider.readL2 serves an L2 row as stale fallback until
// expires_at + 12h. The retention purge must not delete the row at expires_at,
// or the stale fallback is gone after a restart while providers are down.
describe("purgeExpiredExternalRecCache keeps the L2 stale window", () => {
  test("rows expired 1h and exactly 12h ago survive, row expired 13h ago is purged", async () => {
    const now = Date.parse("2026-12-22T00:58:00Z");
    const rows = [
      { cache_key: "stale-window", expires_at: now - 3_600_000 },
      { cache_key: "past-stale", expires_at: now - 13 * 3_600_000 },
      { cache_key: "exactly-12h", expires_at: now - 12 * 3_600_000 },
      { cache_key: "live", expires_at: now + 3_600_000 },
    ];
    const tx = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?");
      if (sql.includes("platform.external_rec_cache")) {
        const cutoff = (values[0] as Date).getTime();
        const deleted = rows.filter((r) => r.expires_at < cutoff);
        for (const d of deleted) rows.splice(rows.indexOf(d), 1);
        return deleted.map((d) => ({ cache_key: d.cache_key }));
      }
      return [];
    }) as never;

    const purged = await purgeExpiredExternalRecCache(tx, now);
    expect(purged).toBe(1);
    expect(rows.map((r) => r.cache_key).sort()).toEqual(["exactly-12h", "live", "stale-window"]);
  });
});
