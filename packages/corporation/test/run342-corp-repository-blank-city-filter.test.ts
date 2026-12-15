import { describe, expect, test } from "vitest";
import { MemoryCorpRepository } from "../src/repository.ts";

describe("corp-repository-blank-city-filter", () => {
  test("corp-repository-blank-city-filter", async () => {
    const repo = new MemoryCorpRepository();
    await repo.upsertTreasuryLedger({ id: "t1", city: "Austin", amountCents: 100, createdAtMs: 1, metadata: {} } as never);
    expect(await repo.listTreasuryLedger("")).toEqual([]);
    expect(await repo.listTreasuryLedger(" Austin ")).toHaveLength(1);
    expect(await repo.listTreasuryLedger()).toHaveLength(1);
  });
});
