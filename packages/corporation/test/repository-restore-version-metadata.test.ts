import { describe, expect, test } from "vitest";
import { createMemoryCorpRepository } from "../src/repository.ts";

const row = () => ({
  id: "led_1", city: "nyc", appId: "ntwrk" as const, entryType: "revenue" as const,
  amountCents: 100, balanceAfterCents: 100, currency: "USD" as const,
  metadata: { nested: { n: 1 } }, createdAtMs: 1_700_000_000_000,
});

describe("repository snapshot restore and metadata copies", () => {
  test("nested metadata cannot be mutated through the caller's or a listed row", async () => {
    const repo = createMemoryCorpRepository();
    const input = row();
    await repo.insertTreasuryLedger(input);
    input.metadata.nested.n = 50;
    const listed = await repo.listTreasuryLedger();
    (listed[0]!.metadata.nested as { n: number }).n = 99;
    const again = await repo.listTreasuryLedger();
    expect((again[0]!.metadata.nested as { n: number }).n).toBe(1);
  });

  test("restore refuses a snapshot version it does not understand, leaving state intact", async () => {
    const repo = createMemoryCorpRepository();
    await repo.insertTreasuryLedger(row());
    const snap = await repo.snapshot();
    await expect(repo.restore({ ...snap, version: 2 as never })).rejects.toThrow(/snapshot version/);
    expect(await repo.listTreasuryLedger()).toHaveLength(1);
    await repo.restore(snap);
    expect(await repo.listTreasuryLedger()).toHaveLength(1);
  });
});
