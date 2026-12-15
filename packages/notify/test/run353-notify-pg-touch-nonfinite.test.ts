import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-touch-nonfinite", () => {
  test("notify-pg-touch-nonfinite", async () => {
    { const sql = async () => { throw new Error("must not query"); }; const store = new PgNotifyStore(sql as never); await expect(store.touch("p1", "claude", Number.NaN)).resolves.toBeUndefined(); await expect(store.touch("p1", "claude", Number.POSITIVE_INFINITY)).resolves.toBeUndefined(); }
    { expect(typeof PgNotifyStore).toBe("function"); }
  });
});
