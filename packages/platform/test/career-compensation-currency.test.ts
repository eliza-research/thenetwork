import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import {
  PublicAtsJobsProvider,
  parseCompensationCents,
} from "../src/external-recs/index.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("parseCompensationCents currency handling", () => {
  test("ignores non-USD dollar prefixes and avoids falling back to the second bound", () => {
    for (const text of [
      "CA$180K – CA$220K",
      "CA$180K – $220K",
      "$180K – CA$220K",
      "C$150k - C$180k",
      "CAD$150k",
      "CAD $150,000 - $180,000",
      "CAD: $150k - $180k",
      "Salary: CA$180k - CA$220k",
      "Salary: CAD $150,000 - $180,000/yr",
      "A$140k - A$170k",
      "AU$140k",
      "AUD $140k - $170k",
      "S$120k - S$150k",
      "SG$120k",
      "SGD $120,000",
      "NZ$130k - NZ$160k",
      "NZD $130k",
      "HK$800k - HK$950k",
      "HKD $800,000",
      "MX$600k - MX$750k",
      "MXN $600k",
      "R$250k - R$300k",
      "BRL $250k",
      "NT$1.2M - NT$1.5M",
      "TWD $1.2M",
      "CAD\u00a0$150k - $180k",
      "AU $140k",
      "AU $140k - AU $170k",
      "NZ $130k",
      "SG $120k",
      "HK $800k",
      "MX $600k",
      "NT $1.2M",
      "CA $150k - CA $180k",
    ]) {
      expect(parseCompensationCents(text), text).toBeUndefined();
    }
  });

  test("ignores trailing non-USD currency codes on singles, ranges, and unit-qualified salaries", () => {
    for (const text of [
      "$150k - $180k CAD",
      "$150,000 - $180,000 CAD per year",
      "$150,000 - $180,000/yr CAD",
      "$150k - $180k (CAD)",
      "$150k CAD - $180k CAD",
      "$150k USD - $180k CAD",
      "$140,000/yr AUD",
      "$120,000 SGD",
      "$800,000 HKD",
      "$600,000 MXN",
      "Salary: $150k - $180k CAD",
      "$100 - $120 CAD/hr",
      "$150k - $180k\u202fCAD",
      "$150k - $180k\u00a0(CAD)",
    ]) {
      expect(parseCompensationCents(text), text).toBeUndefined();
    }
  });

  test("skips non-USD bands to read an explicit US band and keeps line boundaries separate", () => {
    const expected170k = Math.round((170_000 * 100) / 12);
    expect(parseCompensationCents("Canada: CA$180k - CA$220k | US: $150k - $190k")).toBe(expected170k);
    expect(parseCompensationCents("Canada: $180k - $220k CAD | US: $150k - $190k USD")).toBe(expected170k);
    expect(parseCompensationCents("Canada Salary: CA$180k - CA$220k. US Salary: $150k - $190k")).toBe(expected170k);
    expect(parseCompensationCents("US: $150k - $190k\nCAD $180k - $220k")).toBe(expected170k);
    expect(parseCompensationCents("US: $150k - $190k CAD: $180k - $220k")).toBe(expected170k);
    expect(parseCompensationCents("$180k - $220k CAD\n$150k - $190k USD")).toBe(expected170k);
    expect(parseCompensationCents("$180k - $220k CAD\r\n$150k - $190k USD")).toBe(expected170k);
  });

  test("reads explicit US dollar ranges as midpoints instead of truncating to the low bound", () => {
    const expected200k = Math.round((200_000 * 100) / 12);
    expect(parseCompensationCents("US$180K – US$220K")).toBe(expected200k);
    expect(parseCompensationCents("USD$180k - USD$220k")).toBe(expected200k);
    expect(parseCompensationCents("USD $180,000 - USD $220,000")).toBe(expected200k);
    expect(parseCompensationCents("US $180k - US $220k")).toBe(expected200k);
    expect(parseCompensationCents("$180k - $220k USD")).toBe(expected200k);
    expect(parseCompensationCents("$180k USD - $220k USD")).toBe(expected200k);
    expect(parseCompensationCents("$180k - $220k (USD)")).toBe(expected200k);
    expect(parseCompensationCents("Salary: US$180k - US$220k")).toBe(expected200k);
    expect(parseCompensationCents("$80 - $100 USD/hr")).toBe(9_000);
  });

  test("does not mistake US state codes, tech acronyms or a word that touches $ for non-USD currencies", () => {
    expect(parseCompensationCents("$20 equipment. Salary$180k - $220k")).toBe(Math.round((200_000 * 100) / 12));
    expect(parseCompensationCents("Salary$180k. Relocation $5k - $10k")).toBe(Math.round((180_000 * 100) / 12));
    expect(parseCompensationCents("Base$180k - $220k")).toBe(Math.round((200_000 * 100) / 12));
    expect(parseCompensationCents("NY: $180k - CA: $190k")).toBe(Math.round((180_000 * 100) / 12));
    expect(parseCompensationCents("San Francisco, CA $180k - $220k")).toBe(Math.round((200_000 * 100) / 12));
    expect(parseCompensationCents("Senior PHP $150k - $180k")).toBe(Math.round((165_000 * 100) / 12));
    expect(parseCompensationCents("Senior CDN $180k - $220k")).toBe(Math.round((200_000 * 100) / 12));
  });

  test("PublicAtsJobsProvider respects Ashby CAD exclusion and reads US$ summary midpoints", async () => {
    const provider = new PublicAtsJobsProvider([
      { system: "ashby", slug: "acme", companyName: "Acme" },
    ]);
    const res = await provider.fetchCandidates(
      {
        city: "nyc",
        domain: "career",
        kind: "ExtJobOrGig",
        audienceCeiling: "AudienceAdult18",
        publicTags: ["skill:typescript"],
        limit: 10,
      },
      {
        clock: new SimClock(START_MS),
        allowLiveNetwork: true,
        timeoutMs: 5_000,
        maxResponseBytes: 8 * 1024 * 1024,
        userAgent: "TestAgent/1.0",
        env: {},
        fetchImpl: async () => jsonResponse({
          jobs: [
            {
              id: "ash-cad",
              title: "Senior TypeScript Engineer",
              location: "New York, NY",
              isRemote: true,
              jobUrl: "https://jobs.ashbyhq.com/acme/ash-cad",
              descriptionPlain: "TypeScript services. Base salary: CA$180k - CA$220k.",
              compensation: {
                compensationTierSummary: "CA$180K – CA$220K",
                summaryComponents: [
                  { compensationType: "Salary", currencyCode: "CAD", interval: "1Y", minValue: 180_000, maxValue: 220_000 },
                ],
              },
            },
            {
              id: "ash-usd",
              title: "Staff TypeScript Engineer",
              location: "New York, NY",
              isRemote: true,
              jobUrl: "https://jobs.ashbyhq.com/acme/ash-usd",
              descriptionPlain: "TypeScript platform engineering.",
              compensation: {
                compensationTierSummary: "US$180K – US$220K",
                summaryComponents: [
                  { compensationType: "Salary", currencyCode: "USD", interval: "1Y", minValue: 180_000, maxValue: 220_000 },
                ],
              },
            },
          ],
        }),
      },
    );

    expect(res.ok).toBe(true);
    const byUrl = new Map(res.candidates.map((item) => [item.url, item]));
    expect(byUrl.get("https://jobs.ashbyhq.com/acme/ash-cad")?.priceCents).toBeUndefined();
    expect(byUrl.get("https://jobs.ashbyhq.com/acme/ash-usd")?.priceCents).toBe(Math.round((200_000 * 100) / 12));
  });
});
