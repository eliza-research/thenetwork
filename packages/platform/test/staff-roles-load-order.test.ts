import { describe, expect, test } from "vitest";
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
});
