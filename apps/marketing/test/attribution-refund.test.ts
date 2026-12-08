import { describe, expect, it } from "vitest";
import { MarketingAnalyticsRuntime } from "../src/analytics-bridge.ts";

describe("attribution spend", () => {
  it("nets refunds against commits regardless of entry order", async () => {
    const fake = {
      cache: { get: async () => undefined, set: async () => undefined },
      buildEngine: async () => ({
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
    const res = await (MarketingAnalyticsRuntime.prototype as any).getAttribution.call(fake, "last_touch", {});
    expect(res.rows[0].spendCents).toBe(600);
  });
});
