import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-setactive-padded-person", () => {
  test("notify-pg-setactive-padded-person", async () => {
    { const seen: unknown[] = []; const sql = Object.assign(async (_s: unknown, ...v: unknown[]) => { seen.push(...v); return []; }, { array: (v: unknown) => v }); const store = new PgNotifyStore(sql as never); await store.setActive(" p1 ", "claude", false); expect(seen).toContain("p1"); expect(seen).not.toContain(" p1 "); }
    { expect(typeof PgNotifyStore).toBe("function"); }
  });
});
