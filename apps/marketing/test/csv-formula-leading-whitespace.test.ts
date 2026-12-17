import { describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore } from "../src/store.ts";

const TEST_TOKEN = "csv-formula-test-bearer-token-32bytes";
const START_MS = Date.parse("2026-12-06T12:00:00Z");

describe("CSV export neutralizes formula cells behind leading whitespace", () => {
  test("a deal venue name starting with spaces and = is quoted with a leading apostrophe", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock });
    const camp = await store.createCampaign({
      slug: "nyc-csv-formula-audit",
      name: "  +7+7",
      city: "nyc",
      appId: "ntwrk",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 10_000,
      maxTaskCents: 2_000,
      status: "active",
    });
    await store.createBdDeal({
      campaignId: camp.id,
      city: "nyc",
      venueName: "  =2+2+cmd|' /C calc|'!A0",
      vertical: "friendship",
      offeredCents: 5000,
    });
    const server = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: TEST_TOKEN,
    });
    const headers = {
      Authorization: `Bearer ${TEST_TOKEN}`,
      "Content-Type": "application/json",
    };
    try {
      const dealsCsv = await fetch(`${server.url}/api/export/deals?format=csv`, { headers });
      expect(dealsCsv.status).toBe(200);
      const dealsText = await dealsCsv.text();
      expect(dealsText).toContain("'  =2+2+cmd|' /C calc|'!A0");
      expect(dealsText).not.toContain(",  =2+2+cmd|");

      const campaignsCsv = await fetch(`${server.url}/api/export/campaigns?format=csv`, { headers });
      expect(campaignsCsv.status).toBe(200);
      const campaignsText = await campaignsCsv.text();
      expect(campaignsText).toContain("'  +7+7");
    } finally {
      await server.stop();
    }
  });
});
