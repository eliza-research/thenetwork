import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-marktokenredeemed-surface", () => {
  test("notify-pg-marktokenredeemed-surface", async () => {
    { const sql = async () => { throw new Error("must not query"); }; const store = new PgNotifyStore(sql as never); await expect(store.markTokenRedeemed("T-7F3K9Q", "bogus" as never, 2000)).resolves.toBeUndefined(); }
    { expect(typeof PgNotifyStore).toBe("function"); }
  });
});
