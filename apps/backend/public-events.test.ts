import { describe, expect, test } from "vitest";
import { createPublicEventRefresh } from "./public-events.ts";
import type { SQL } from "../../packages/core/src/runtime/postgres.ts";

function makeStubSql(opts: {
  locked?: boolean;
  checkedAt?: unknown;
  unlockThrows?: Error;
  maxQueryThrows?: Error;
}) {
  let unlocked = 0;
  let released = 0;
  const lease = Object.assign(
    async (strings: TemplateStringsArray) => {
      const q = strings.join(" ");
      if (q.includes("pg_try_advisory_lock")) return [{ locked: opts.locked ?? true }];
      if (q.includes("pg_advisory_unlock")) {
        unlocked++;
        if (opts.unlockThrows) throw opts.unlockThrows;
        return [{ pg_advisory_unlock: true }];
      }
      if (q.includes("max(checked_at)")) {
        if (opts.maxQueryThrows) throw opts.maxQueryThrows;
        return [{ checked_at: opts.checkedAt ?? null }];
      }
      return [];
    },
    {
      release: () => {
        released++;
      },
    },
  );
  const tx = Object.assign(
    async (strings: TemplateStringsArray) => {
      const q = strings.join(" ");
      if (q.includes("from network.public_event_imports")) return [];
      return [];
    },
    {
      json: (v: unknown) => v,
    },
  );
  const sql = {
    reserve: async () => lease,
    begin: async <T>(fn: (t: typeof tx) => Promise<T>) => fn(tx),
  } as unknown as SQL;
  return { sql, stats: () => ({ unlocked, released }) };
}

describe("createPublicEventRefresh hardening", () => {
  test("handles fractional clock timestamps and ISO-string/invalid checked_at without RangeError", async () => {
    const baseMs = Date.parse("2026-10-08T12:00:00.000Z");
    const { sql, stats } = makeStubSql({
      checkedAt: new Date(baseMs - 60_000).toISOString(),
    });
    const refresh = createPublicEventRefresh({
      sql,
      clock: { now: () => baseMs + 0.75 },
    });
    expect(await refresh()).toEqual({ kind: "not_due" });
    expect(stats()).toEqual({ unlocked: 1, released: 1 });
  });

  test("rejects non-finite clock timestamps cleanly and still unlocks/releases", async () => {
    const { sql, stats } = makeStubSql({ checkedAt: null });
    const refresh = createPublicEventRefresh({
      sql,
      clock: { now: () => Number.NaN },
    });
    await expect(refresh()).rejects.toThrow(/Invalid clock timestamp/);
    expect(stats()).toEqual({ unlocked: 1, released: 1 });
  });

  test("preserves the primary error when pg_advisory_unlock also fails in finally", async () => {
    const { sql, stats } = makeStubSql({
      checkedAt: null,
      maxQueryThrows: new Error("primary DB read failure"),
      unlockThrows: new Error("secondary unlock socket error"),
    });
    const refresh = createPublicEventRefresh({
      sql,
      clock: { now: () => Date.parse("2026-10-08T12:00:00.000Z") },
    });
    await expect(refresh()).rejects.toThrow("primary DB read failure");
    expect(stats()).toEqual({ unlocked: 1, released: 1 });
  });

  test("ignores Invalid Date in checked_at instead of throwing RangeError", async () => {
    const { sql, stats } = makeStubSql({
      checkedAt: new Date(Number.NaN),
    });
    const refresh = createPublicEventRefresh({
      sql,
      clock: { now: () => Date.parse("2026-10-08T12:00:00.000Z") },
      request: async () => new Response(null, { status: 503 }),
    });
    await expect(refresh()).rejects.toThrow(/HTTP 503/);
    expect(stats()).toEqual({ unlocked: 1, released: 1 });
  });

  test("passes truncated integer clock into importPublicEvents when a fractional-clock refresh is due", async () => {
    const baseMs = Date.parse("2026-10-08T12:00:00.000Z");
    const { sql, stats } = makeStubSql({ checkedAt: null });
    const listing = [{
      guid: "123456",
      link: { url: "https://www.nycgovparks.org/events/2026/10/09/morning-walk" },
      title: "Morning Walk in Central Park",
      location: "Central Park",
      parknames: "Central Park",
      starttime: "2026-10-09T14:00:00.000",
      endtime: "2026-10-09T15:30:00.000",
      categories: "Walks|Nature",
      coordinates: "40.7812,-73.9665",
      description: "Open to all ages.",
    }];
    const refresh = createPublicEventRefresh({
      sql,
      clock: { now: () => baseMs + 0.75 },
      request: async () => new Response(JSON.stringify(listing), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    });
    expect(await refresh()).toEqual({ kind: "scanned", published: true, events: 1 });
    expect(stats()).toEqual({ unlocked: 1, released: 1 });
  });
});
