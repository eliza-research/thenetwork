import { describe, expect, it } from "vitest";
import { handleCorpComputePoolRequest } from "../src/services/corp-compute-pool.ts";
describe("corp compute pool ledger totals", () => {
  it("keeps a __proto__ contributor total", async () => {
    const ctx = {
      registry: { clock: { now: () => 0 } },
      state: { corp: { computePool: {
        batches: new Map(), totalPaidCents: 7, rejectedAttempts: [],
        payoutLedger: [
          { contributorId: "__proto__", amountCents: 5 },
          { contributorId: "a", amountCents: 2 },
        ],
      } } },
    } as never;
    const url = new URL("http://mock/mock/corp/compute-pool/ledger");
    const result = await handleCorpComputePoolRequest(ctx, new Request(url), url);
    const body = await result!.response.json() as { byContributor: Record<string, number> };
    expect(Object.hasOwn(body.byContributor, "__proto__")).toBe(true);
    expect(body.byContributor["__proto__"]).toBe(5);
    expect(body.byContributor.a).toBe(2);
  });
});
