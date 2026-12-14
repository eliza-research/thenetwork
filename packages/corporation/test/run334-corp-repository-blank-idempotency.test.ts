import { describe, expect, test } from "vitest";
import { MemoryCorpRepository } from "../src/repository.ts";

describe("corp-repository-blank-idempotency", () => {
  test("corp-repository-blank-idempotency", async () => {
    const repo = new MemoryCorpRepository(); const row = (id: string, key: string) => ({ id, city: "nyc", appId: "ntwrk", entryType: "revenue", amountCents: 100, balanceAfterCents: 100, currency: "USD", idempotencyKey: key, metadata: {}, createdAtMs: 1 }) as never;
    await repo.insertTreasuryLedger(row("r1", "")); await repo.insertTreasuryLedger(row("r2", "  ")); expect((await repo.listTreasuryLedger()).length).toBe(2);
    await repo.insertTreasuryLedger(row("r3", "key1")); await repo.insertTreasuryLedger(row("r4", " key1 ")); expect((await repo.listTreasuryLedger()).length).toBe(3);
  });
});
