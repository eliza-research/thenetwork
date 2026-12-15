import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-insert-token-normalise", () => {
  test("notify-pg-insert-token-normalise", async () => {
    const seen: unknown[] = [];
    const sql = Object.assign(async (strings: TemplateStringsArray, ...values: unknown[]) => { seen.push(...values); return [{ token: values[0] }]; }, { array: (v: unknown) => v });
    const store = new PgNotifyStore(sql as never);
    await expect(store.insertToken({ token: " t-7f3k9q ", personId: "p1", itemIds: [1], issuedAt: 0, expiresAt: 1000 } as never)).resolves.toBe(true);
    expect(seen).toContain("T-7F3K9Q");
    expect(seen).not.toContain(" t-7f3k9q ");
    const before = seen.length;
    await expect(store.insertToken({ token: "T-ZZZZZZ", personId: "p1", itemIds: [1], issuedAt: 0, expiresAt: 1000 } as never)).resolves.toBe(false);
    expect(seen.length).toBe(before);
  });
});
