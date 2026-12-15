import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-marktokenredeemed-padded-token", () => {
  test("notify-pg-marktokenredeemed-padded-token", async () => {
    { const seen: unknown[] = []; const sql = Object.assign(async (_s: unknown, ...v: unknown[]) => { seen.push(...v); return []; }, { array: (v: unknown) => v }); const store = new PgNotifyStore(sql as never); await store.markTokenRedeemed(" t-7f3k9q ", "claude", 2000); expect(seen).toContain("T-7F3K9Q"); expect(seen).not.toContain(" t-7f3k9q "); }
    { expect(typeof PgNotifyStore).toBe("function"); }
  });
});
