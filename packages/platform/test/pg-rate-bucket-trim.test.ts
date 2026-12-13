import { describe, expect, test } from "vitest";
import { PgPeopleStore } from "../src/pg-store.ts";
describe("PgPeopleStore rate bucket trimming", () => {
  test("padded values reach SQL trimmed", async () => {
    const calls: unknown[][] = [];
    const sql = Object.assign((_s: TemplateStringsArray, ...values: unknown[]) => { calls.push(values); return Promise.resolve([{ id: 7, count: 1 }]); },
      { array: (v: unknown) => v, begin: async (fn: (tx: unknown) => Promise<unknown>) => fn(sql) }) as never;
    const store = new PgPeopleStore(sql);
    await store.hit(" sms:+12125550101 ", 60_000, 120_000);
    await store.hitAll([{ key: " sms:+12125550101 ", windowMs: 60_000 }, { key: "sms:+12125550101", windowMs: 60_000 }], 120_000, () => ({ count: true, value: null }));
    const flat = calls.flat(3).map(String);
    expect(flat.some((v) => v !== v.trim())).toBe(false);
  });
});
