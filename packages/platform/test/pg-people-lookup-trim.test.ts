import { describe, expect, test } from "vitest";
import { PgPeopleStore } from "../src/pg-store.ts";
describe("PgPeopleStore lookup trimming", () => {
  test("padded ids reach SQL trimmed", async () => {
    const calls: unknown[][] = [];
    const sql = ((_strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push(values);
      return Promise.resolve([]);
    }) as never;
    const store = new PgPeopleStore(sql);
    await store.getPerson(" p1 ");
    await store.findPhone(" +12125550144 ");
    await store.minorSignalOpen(" p1 ");
    await store.teenBarred(" hash1 ");
    await store.isSuppressed(" hash1 ");
    await store.getWorkModes(" p1 ");
    expect(calls.flat()).toContain("p1");
    expect(calls.flat()).toContain("+12125550144");
    expect(calls.flat()).toContain("hash1");
    expect(calls.flat()).not.toContain(" p1 ");
    expect(calls.flat()).not.toContain(" hash1 ");
  });
});
