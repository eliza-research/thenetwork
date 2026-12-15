import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-expire-nonfinite", () => {
  test("notify-pg-expire-nonfinite", async () => {
    { const sql = async () => { throw new Error("must not query"); }; const store = new PgNotifyStore(sql as never); await expect(store.expireDeliveries(Number.NaN, 2000)).resolves.toEqual([]); await expect(store.expireDeliveries(1000, Number.POSITIVE_INFINITY)).resolves.toEqual([]); }
    { expect(typeof PgNotifyStore).toBe("function"); }
  });
});
