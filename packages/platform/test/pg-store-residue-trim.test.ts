import { describe, expect, it } from "vitest";
import { PgPeopleStore } from "../src/pg-store.ts";

describe("pg store residue trimming", () => {
  it("binds trimmed share, staff-ban and cleanup values", async () => {
    const values: unknown[] = [];
    const sql = (strings: TemplateStringsArray, ...vals: unknown[]) => {
      values.push(...vals);
      return Promise.resolve([]);
    };
    (sql as never as { array: (v: unknown[]) => unknown[] }).array = (v: unknown[]) => v;
    (sql as never as { begin: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown> }).begin = (fn) => fn(sql);
    const store = new PgPeopleStore(sql as never);
    await store.putShareGrant({ personId: " p1 ", fromApp: "ntwrk", toApp: "slop", fields: [" first_name ", "first_name", ""], grantedAt: 0, revokedAt: null } as never);
    await store.staffBans(" p1 ", "phone" as never, [" hash1 ", "hash1", ""]);
    await store.completeStaffBans([" ban1 ", "ban1", ""], 0);
    await store.pendingUnderageCleanup(2.9);
    const flat = values.flatMap(v => Array.isArray(v) ? v : [v]);
    const strings = flat.filter((v): v is string => typeof v === "string");
    expect(strings.some(v => v !== v.trim())).toBe(false);
    expect(strings.filter(v => v === "first_name")).toHaveLength(1);
    expect(flat).toContain(2);
  });
});
