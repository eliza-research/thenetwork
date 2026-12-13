import { describe, expect, test } from "vitest";
import { PgPeopleStore } from "../src/pg-store.ts";
describe("PgPeopleStore ban and share-grant trimming", () => {
  test("padded ids and fields reach SQL trimmed", async () => {
    const calls: unknown[][] = [];
    const sql = Object.assign((_s: TemplateStringsArray, ...values: unknown[]) => { calls.push(values); return Promise.resolve([]); },
      { array: (v: unknown) => v, begin: async (fn: (tx: unknown) => Promise<unknown>) => fn(sql) }) as never;
    const store = new PgPeopleStore(sql);
    await store.putShareGrant({ personId: " p1 ", fromApp: "ntwrk", toApp: "friends", fields: [" name ", "name", ""], grantedAt: 1, revokedAt: null } as never);
    await store.ban({ id: " ban1 ", scope: "person", personId: " p1 ", phoneHash: " h1 ", reason: " abuse ", reportId: " r1 ", bannedBy: " staff1 ", at: 1 } as never);
    await store.completeStaffBans([" ban1 ", "ban1"], 2);
    const flat = calls.flat(2);
    expect(flat).toContain("p1");
    expect(flat).toContain("ban1");
    expect(flat).toContain("h1");
    expect(flat).not.toContain(" p1 ");
    expect(flat).not.toContain(" ban1 ");
    expect(calls.flat()).toContainEqual(["name"]);
  });
});
