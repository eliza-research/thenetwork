import { describe, expect, test } from "vitest";
import { PgPeopleStore } from "../src/pg-store.ts";
describe("PgPeopleStore phone-change trimming", () => {
  test("padded values reach SQL trimmed", async () => {
    const calls: unknown[][] = [];
    const sql = Object.assign((_s: TemplateStringsArray, ...values: unknown[]) => { calls.push(values); return Promise.resolve([{ id: 7, count: 1 }]); },
      { array: (v: unknown) => v, begin: async (fn: (tx: unknown) => Promise<unknown>) => fn(sql) }) as never;
    const store = new PgPeopleStore(sql);
    await store.putPhoneChange({ id: " ch1 ", personId: " p1 ", app: "ntwrk", newE164: " +12125550102 ", requestedBy: " member ", requestedAt: 1, confirmedAt: null, oldHash: " h1 ", newHash: " h2 " } as never);
    await store.pendingPhoneChange(" p1 ");
    await store.movePhone({ changeId: " ch1 ", personId: " p1 ", oldE164: " +12125550101 ", newE164: " +12125550102 ", oldHash: " h1 ", newHash: " h2 ", now: () => 1 } as never);
    const flat = calls.flat(3).map(String);
    expect(flat.some((v) => v !== v.trim())).toBe(false);
  });
});
