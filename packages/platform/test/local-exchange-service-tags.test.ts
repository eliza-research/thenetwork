import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { LocalExchangeDeepLinkProvider } from "../src/external-recs/local-exchange.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

async function serviceUrls(publicTags: string[]): Promise<string[]> {
  const provider = new LocalExchangeDeepLinkProvider();
  const res = await provider.fetchCandidates(
    {
      city: "nyc",
      domain: "exchange",
      kind: "ExtClassifiedExchange",
      publicTags,
      category: "services",
      audienceCeiling: "AudienceAdult18",
      limit: 5,
    },
    {
      clock: new SimClock(START_MS),
      allowLiveNetwork: false,
      timeoutMs: 3000,
      maxResponseBytes: 64_000,
      userAgent: "test",
      env: {},
    },
  );
  expect(res.ok).toBe(true);
  return res.candidates.map((c) => c.url);
}

describe("local exchange service tag separators", () => {
  test("hyphen and space spellings resolve to the same service as underscores", async () => {
    for (const tag of ["service_type:home_repair", "service_type:home-repair", "service_type:home repair", "Home Repair"]) {
      const urls = await serviceUrls([tag]);
      expect(urls.some((u) => u.includes("taskrabbit.com/services/minor-home-repairs")), tag).toBe(true);
    }
    for (const tag of ["service_type:house_cleaning", "service_type:house-cleaning", "service_type:house cleaning"]) {
      const urls = await serviceUrls([tag]);
      expect(urls.some((u) => u.includes("taskrabbit.com/services/cleaning")), tag).toBe(true);
      expect(urls.some((u) => u.includes("thumbtack.com/k/house-cleaning/")), tag).toBe(true);
    }
  });

  test("plural and concatenated spellings resolve to the same service", async () => {
    for (const tag of ["service_type:home_repairs", "Home Repairs"]) {
      const urls = await serviceUrls([tag]);
      expect(urls.some((u) => u.includes("taskrabbit.com/services/minor-home-repairs")), tag).toBe(true);
    }
    for (const tag of ["service_type:cleaning", "service_type:housecleaning", "service_type:cleanings"]) {
      const urls = await serviceUrls([tag]);
      expect(urls.some((u) => u.includes("taskrabbit.com/services/cleaning")), tag).toBe(true);
      expect(urls.some((u) => u.includes("thumbtack.com/k/house-cleaning/")), tag).toBe(true);
    }
  });

  test("a tag that only contains a service word as a substring does not resolve to it", async () => {
    const urls = await serviceUrls(["service_type:removing"]);
    expect(urls.some((u) => u.includes("taskrabbit.com/services/help-moving"))).toBe(false);
    expect(urls.some((u) => u.includes("thumbtack.com/k/movers/"))).toBe(false);
  });
});
