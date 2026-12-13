import { describe, expect, test } from "vitest";
import { PgPeopleStore } from "../src/pg-store.ts";
describe("PgPeopleStore pending trimming", () => {
  test("padded values reach SQL trimmed", async () => {
    const calls: unknown[][] = [];
    const sql = Object.assign((_s: TemplateStringsArray, ...values: unknown[]) => { calls.push(values); return Promise.resolve([{ id: 7, count: 1 }]); },
      { array: (v: unknown) => v, begin: async (fn: (tx: unknown) => Promise<unknown>) => fn(sql) }) as never;
    const store = new PgPeopleStore(sql);
    await store.putPending({ phoneHash: " hash1 ", kind: "name", app: "ntwrk", name: " Maya ", age: 30, birthDate: " 1996-01-01 ", homeCity: " nyc ", at: 1 } as never);
    await store.getPending(" hash1 ", "name" as never);
    await store.deletePending(" hash1 ");
    await store.suppress(" hash1 ", " stop ", 1);
    const flat = calls.flat(3).map(String);
    expect(flat.some((v) => v !== v.trim())).toBe(false);
  });
});
