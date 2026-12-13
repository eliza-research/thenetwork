import { describe, expect, test } from "vitest";
import { PgPeopleStore } from "../src/pg-store.ts";
describe("PgPeopleStore consent trimming", () => {
  test("padded values reach SQL trimmed", async () => {
    const calls: unknown[][] = [];
    const sql = Object.assign((_s: TemplateStringsArray, ...values: unknown[]) => { calls.push(values); return Promise.resolve([{ id: 7, count: 1 }]); },
      { array: (v: unknown) => v, begin: async (fn: (tx: unknown) => Promise<unknown>) => fn(sql) }) as never;
    const store = new PgPeopleStore(sql);
    await store.addConsent({ e164: " +12125550101 ", app: "ntwrk", line: " sms ", state: "opted_in", source: " keyword ", wording: " yes ", ref: " ref-1 ", namedApp: " ntwrk ", at: 1 } as never);
    await store.lastConsent(" +12125550101 ", "ntwrk" as never);
    await store.consentEvents(" +12125550101 ", "ntwrk" as never);
    const flat = calls.flat(3).map(String);
    expect(flat.some((v) => v !== v.trim())).toBe(false);
  });
});
