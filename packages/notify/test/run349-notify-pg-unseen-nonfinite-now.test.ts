import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";
import { readFileSync } from "node:fs";

describe("notify-pg-unseen-nonfinite-now", () => {
  test("notify-pg-unseen-nonfinite-now", async () => {
    { const sql = async () => { throw new Error("must not query"); }; const store = new PgNotifyStore(sql as never); await expect(store.unseen("p1", Number.NaN)).resolves.toEqual([]); await expect(store.peopleWithPending(Number.POSITIVE_INFINITY)).resolves.toEqual([]); }
    { expect(readFileSync(new URL("../src/pg-store.ts", import.meta.url), "utf8")).toContain("peopleWithPending"); }
  });
});
