import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-markseen-empty-ids", () => {
  test("notify-pg-markseen-empty-ids", async () => {
    let calls = 0;
    const sql = (() => { calls++; throw new Error("query issued"); }) as never;
    const store = new PgNotifyStore(sql);
    await expect(store.markSeen("p1", "claude", 2000, [])).resolves.toEqual([]);
    expect(calls).toBe(0);
  });
});
