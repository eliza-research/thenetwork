import { describe, expect, test } from "vitest";
import { summarizeIntentDemand } from "../src/analytics/intent-taxonomy.ts";

describe("core-intent-demand-city", () => {
  test("core-intent-demand-city", () => {
    const rows = summarizeIntentDemand([{ appId: "friends", city: " NYC ", fulfilled: false }, { appId: "friends", city: "nyc", fulfilled: true }] as never);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.openRequests7d).toBe(1);
  });
});
