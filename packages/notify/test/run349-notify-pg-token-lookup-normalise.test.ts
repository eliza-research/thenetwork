import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-token-lookup-normalise", () => {
  test("notify-pg-token-lookup-normalise", async () => {
    { const seen: unknown[][] = []; const row = { token: "T-7F3K9Q", person_id: "p1", item_ids: [1], issued_at: new Date(1000), expires_at: new Date(9999) }; const sql = async (_s: unknown, ...values: unknown[]) => { seen.push(values); return [row]; }; const store = new PgNotifyStore(sql as never); await expect(store.getToken(" t-7f3k9q ")).resolves.toMatchObject({ token: "T-7F3K9Q" }); expect(seen[0]).toContain("T-7F3K9Q"); }
    { const seen: unknown[][] = []; const row = { token: "T-7F3K9Q", person_id: "p1", item_ids: [1], issued_at: new Date(1000), expires_at: new Date(9999) }; const sql = async (_s: unknown, ...values: unknown[]) => { seen.push(values); return [row]; }; const store = new PgNotifyStore(sql as never); await store.markTokenRedeemed("T-7F3K9Q", "claude", 2000); expect(seen[0]).toContain("T-7F3K9Q"); }
  });
});
