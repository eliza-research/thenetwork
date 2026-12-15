import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-inserttoken-padded-person", () => {
  test("notify-pg-inserttoken-padded-person", async () => {
    { const seen: unknown[] = []; const sql = Object.assign(async (_s: unknown, ...v: unknown[]) => { seen.push(...v); return [{ token: "T-7F3K9Q" }]; }, { array: (v: unknown) => v }); const store = new PgNotifyStore(sql as never); await expect(store.insertToken({ token: "T-7F3K9Q", personId: " p1 ", itemIds: ["inb_1"], issuedAt: 1000, expiresAt: 2000 })).resolves.toBe(true); expect(seen).toContain("p1"); expect(seen).not.toContain(" p1 "); }
    { expect(typeof PgNotifyStore).toBe("function"); }
  });
});
