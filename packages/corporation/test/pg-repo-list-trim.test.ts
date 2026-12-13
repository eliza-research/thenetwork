import { describe, expect, test } from "vitest";
import { createPgCorpRepository } from "../src/repository.ts";
function stubSql() {
  const calls: unknown[][] = [];
  const sql = Object.assign(
    ((_strings: TemplateStringsArray, ...values: unknown[]) => { calls.push(values); return Promise.resolve([]); }) as never,
    { array: (v: unknown) => v },
  );
  return { sql, calls };
}
describe("PG repository list filter trimming", () => {
  test("padded filters reach SQL trimmed and a blank filter lists all", async () => {
    const { sql, calls } = stubSql();
    const repo = createPgCorpRepository(sql as never);
    await repo.listTreasuryLedger(" nyc ");
    await repo.listOwnershipUnits(" h1 ");
    await repo.listAssemblyVotes(" p1 ");
    await repo.listCostPerMauDaily(" 2026-12-13 ");
    await repo.listTreasuryLedger("   ");
    expect(calls.map(c => c[0])).toEqual(["nyc", "h1", "p1", "2026-12-13", undefined]);
  });
});
