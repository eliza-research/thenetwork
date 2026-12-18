import { describe, expect, test } from "vitest";
import { MemoryOAuthStore, type AuditRow } from "../src/store.ts";

const row = (at: number): AuditRow => ({ at, kind: "token_issued", clientId: null, grantId: null, app: null, detail: null });

describe("MemoryOAuthStore.auditRows limit", () => {
  test("a zero or negative limit returns no rows, like SQL LIMIT", async () => {
    const store = new MemoryOAuthStore();
    await store.audit(row(1));
    await store.audit(row(2));
    expect(await store.auditRows(0)).toEqual([]);
    expect(await store.auditRows(-1)).toEqual([]);
  });

  test("a positive limit returns the most recent rows in order", async () => {
    const store = new MemoryOAuthStore();
    await store.audit(row(1));
    await store.audit(row(2));
    expect((await store.auditRows(1)).map(r => r.at)).toEqual([2]);
    expect((await store.auditRows()).map(r => r.at)).toEqual([1, 2]);
  });
});
