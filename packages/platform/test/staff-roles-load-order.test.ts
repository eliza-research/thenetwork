import { describe, expect, test, vi } from "vitest";
import { PgStaffRoles } from "../src/staff.ts";

type Row = { email: string; role: string; app_id: string | null };

describe("PgStaffRoles load ordering", () => {
  test("a slow stale load must not resurrect a revoked grant", async () => {
    const resolvers: ((rows: Row[]) => void)[] = [];
    const sql = (() => new Promise<Row[]>((resolve) => resolvers.push(resolve))) as never;
    const roles = new PgStaffRoles(sql, 60_000, 5 * 60_000, () => 1_000_000);

    const stale = roles.load();
    const fresh = roles.load();
    expect(resolvers).toHaveLength(2);

    resolvers[1]([]);
    await fresh;
    expect(roles.grants("rev@example.org")).toEqual([]);

    resolvers[0]([{ email: "rev@example.org", role: "safety", app_id: null }]);
    await stale;
    expect(roles.grants("rev@example.org")).toEqual([]);
  });

  test("a slow stale failure must not clear a fresh load", async () => {
    const pending: { resolve: (rows: Row[]) => void; reject: (e: Error) => void }[] = [];
    const sql = (() => new Promise<Row[]>((resolve, reject) => pending.push({ resolve, reject }))) as never;
    const roles = new PgStaffRoles(sql, 60_000, 5 * 60_000, () => 1_000_000);

    const stale = roles.load();
    const fresh = roles.load();
    pending[1].resolve([{ email: "keep@example.org", role: "safety", app_id: null }]);
    await fresh;
    expect(roles.grants("keep@example.org")).toEqual([{ role: "safety", app: "*" }]);

    const missing = Object.assign(new Error("relation does not exist"), { code: "42P01" });
    pending[0].reject(missing);
    await stale;
    expect(roles.grants("keep@example.org")).toEqual([{ role: "safety", app: "*" }]);
  });

  test("when fresh and stale both fail, the stale failure must not clear or re-warn", async () => {
    const pending: { resolve: (rows: Row[]) => void; reject: (e: Error) => void }[] = [];
    const sql = (() => new Promise<Row[]>((resolve, reject) => pending.push({ resolve, reject }))) as never;
    const roles = new PgStaffRoles(sql, 60_000, 5 * 60_000, () => 1_000_000);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const seed = roles.load();
      pending[0].resolve([{ email: "keep@example.org", role: "safety", app_id: null }]);
      await seed;

      const stale = roles.load();
      const fresh = roles.load();
      pending[2].reject(new Error("connection reset"));
      await fresh;
      expect(roles.grants("keep@example.org")).toEqual([{ role: "safety", app: "*" }]);
      expect(warn).toHaveBeenCalledTimes(1);

      const missing = Object.assign(new Error("relation does not exist"), { code: "42P01" });
      pending[1].reject(missing);
      await stale;
      expect(roles.grants("keep@example.org")).toEqual([{ role: "safety", app: "*" }]);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test("timer ticks that overlap a slow load stay sequence-guarded, and start is idempotent", async () => {
    vi.useFakeTimers();
    try {
      const pending: { resolve: (rows: Row[]) => void; reject: (e: Error) => void }[] = [];
      const sql = (() => new Promise<Row[]>((resolve, reject) => pending.push({ resolve, reject }))) as never;
      const roles = new PgStaffRoles(sql, 60_000, 5 * 60_000, () => 1_000_000);

      const starting = roles.start();
      pending[0].resolve([{ email: "rev@example.org", role: "safety", app_id: null }]);
      await starting;
      const second = roles.start();
      await Promise.resolve();
      await Promise.resolve();
      expect(pending).toHaveLength(1);
      await second;

      vi.advanceTimersByTime(60_000);
      expect(pending).toHaveLength(2);
      vi.advanceTimersByTime(60_000);
      expect(pending).toHaveLength(3);

      pending[2].resolve([]);
      await Promise.resolve();
      await Promise.resolve();
      expect(roles.grants("rev@example.org")).toEqual([]);

      pending[1].resolve([{ email: "rev@example.org", role: "safety", app_id: null }]);
      await Promise.resolve();
      await Promise.resolve();
      expect(roles.grants("rev@example.org")).toEqual([]);

      roles.stop();
      vi.advanceTimersByTime(180_000);
      expect(pending).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
