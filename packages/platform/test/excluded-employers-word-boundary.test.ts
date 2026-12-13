import { describe, expect, test } from "vitest";
import type { ExternalRecommendation } from "@thenetwork/core";
import { filterExcludedEmployers } from "../src/external-recs/index.ts";

const rec = (id: string, title: string, summary: string, venue: string, url: string): ExternalRecommendation => ({
  id,
  provider: "public_ats",
  kind: "ExtJobOrGig",
  domain: "business",
  city: "nyc",
  title,
  summary,
  venue,
  url,
  audienceCeiling: "AudienceAdult18",
  vettedAllAges: false,
  tags: [],
  attribution: "test",
  simHashHex: "0",
  fetchedAt: 0,
  expiresAt: 0,
});

describe("excluded employer matching", () => {
  test("excludes the named employer but not longer words containing it", () => {
    const items = [
      rec("meta", "Engineer at Meta", "Platform", "Meta", "https://example.com/jobs/1"),
      rec("metabase", "Staff Engineer at Metabase", "Build metadata tooling", "Metabase", "https://example.com/jobs/2"),
      rec("block", "Engineer at Block", "Payments", "Block", "https://block.xyz/jobs/3"),
      rec("blockchain", "Blockchain Engineer at Acme", "Crypto infra", "Acme", "https://example.com/jobs/4"),
    ];
    expect(filterExcludedEmployers(items, ["Meta"]).map((i) => i.id)).toEqual(["metabase", "block", "blockchain"]);
    expect(filterExcludedEmployers(items, ["Block"]).map((i) => i.id)).toEqual(["meta", "metabase", "blockchain"]);
    expect(filterExcludedEmployers(items, ["Acme Corp"])).toEqual(items);
  });
});
