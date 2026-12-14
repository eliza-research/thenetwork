import { describe, expect, test } from "vitest";
import { MemoryCorpRepository } from "../src/repository.ts";

describe("corp-repository-metadata-deep-copy", () => {
  test("corp-repository-metadata-deep-copy", async () => {
    const repo = new MemoryCorpRepository(); const row = { id: "t1", city: "nyc", appId: "ntwrk", entryType: "credit", amountCents: 100, balanceAfterCents: 100, currency: "USD", metadata: { nested: { note: "original" } }, createdAtMs: 1 } as never; await repo.insertTreasuryLedger(row); (row as { metadata: { nested: { note: string } } }).metadata.nested.note = "mutated"; const listed = await repo.listTreasuryLedger(); expect((listed[0]?.metadata.nested as { note: string }).note).toBe("original"); (listed[0]?.metadata.nested as { note: string }).note = "mutated-again"; expect(((await repo.listTreasuryLedger())[0]?.metadata.nested as { note: string }).note).toBe("original");
    const repo2 = new MemoryCorpRepository(); await repo2.insertTreasuryLedger({ id: "t1", city: "nyc", appId: "ntwrk", entryType: "credit", amountCents: 100, balanceAfterCents: 100, currency: "USD", metadata: { note: "x" }, createdAtMs: 1 } as never); expect((await repo2.listTreasuryLedger())[0]?.metadata.note).toBe("x"); const repo3 = new MemoryCorpRepository(); await repo3.insertTreasuryLedger({ id: "t2", city: "nyc", appId: "ntwrk", entryType: "credit", amountCents: 1, balanceAfterCents: 1, currency: "USD", metadata: {}, createdAtMs: 2 } as never); expect((await repo3.listTreasuryLedger())[0]?.metadata).toEqual({});
  });
});
