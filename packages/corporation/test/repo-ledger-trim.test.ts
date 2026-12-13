import { describe, expect, test } from "vitest";
import { MemoryCorpRepository } from "../src/repository.ts";
describe("MemoryCorpRepository treasury ledger trimming", () => {
  test("padded re-inserts dedupe by id and by idempotency key", async () => {
    const repo = new MemoryCorpRepository();
    const row = {
      id: "led1", city: "nyc", appId: "ntwrk", entryType: "revenue",
      amountCents: 100, balanceAfterCents: 100, currency: "USD",
      idempotencyKey: "key1", metadata: {}, createdAtMs: 1000,
    } as never;
    await repo.insertTreasuryLedger(row);
    await repo.insertTreasuryLedger({ ...(row as object), id: " led1 ", idempotencyKey: "other" } as never);
    await repo.insertTreasuryLedger({ ...(row as object), id: "led2", idempotencyKey: " key1 " } as never);
    const rows = await repo.listTreasuryLedger();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe("led1");
    expect(rows[0]?.idempotencyKey).toBe("key1");
  });
});
