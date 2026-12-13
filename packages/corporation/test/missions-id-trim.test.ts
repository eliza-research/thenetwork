import { describe, expect, test } from "vitest";
import { MissionsEngine } from "../src/missions.ts";
describe("MissionsEngine id trimming", () => {
  test("W-9 and campaign ids match across padding", () => {
    const engine = new MissionsEngine();
    engine.recordW9OnFile(" p1 ");
    expect(engine.hasW9OnFile("p1")).toBe(true);
    engine.recordW9OnFile("   ");
    expect(engine.hasW9OnFile("")).toBe(false);
    const first = engine.createCampaign({ campaignId: " cmp1 ", title: "Builders meetup", city: "nyc" });
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.campaign.campaignId).toBe("cmp1");
    const dup = engine.createCampaign({ campaignId: "cmp1", title: "Builders meetup", city: "nyc" });
    expect(dup.ok).toBe(false);
    const blank = engine.createCampaign({ campaignId: "  ", title: "Other meetup", city: "nyc" });
    expect(blank.ok).toBe(true);
    if (blank.ok) expect(blank.campaign.campaignId).not.toBe("");
  });
});
