import { describe, expect, it } from "vitest";
import { MarketingAnalyticsRuntime } from "../src/analytics-bridge.ts";

describe("attribution spend", () => {
  it("nets refunds against commits regardless of entry order", async () => {
    const fake = {
      cache: {
        get: () => Promise.resolve(undefined),
        set: () => Promise.resolve(undefined),
      },
      buildEngine: () => Promise.resolve({
        engine: {
          computeAttribution: () => [{
            campaignId: "c1", visits: 10, verifiedAdultSignups: 2, spendCents: 0,
          }],
        },
        // listBudgetEntries is newest-first: the refund arrives before its commit.
        commitEntries: [
          { campaignId: "c1", adapterId: "a", amountCents: -400, occurredAt: 2000 },
          { campaignId: "c1", adapterId: "a", amountCents: 1000, occurredAt: 1000 },
        ],
      }),
    };
    // eslint-disable-next-line @typescript-eslint/unbound-method -- invoked via .call(fake) below
    const getAttribution = MarketingAnalyticsRuntime.prototype.getAttribution as unknown as (
      this: typeof fake,
      model: string,
      filter: Record<string, never>,
    ) => Promise<{ rows: Array<{ spendCents: number }> }>;
    const res = await getAttribution.call(fake, "last_touch", {});
    expect(res.rows[0]?.spendCents).toBe(600);
  });
});
