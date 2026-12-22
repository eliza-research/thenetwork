import { describe, expect, it } from "vitest";
import { summarizeConnectedSources } from "../src/packs/network/judgeContext.ts";

describe("summarizeConnectedSources canonical sync field", () => {
  const NOW = Date.UTC(2026, 11, 22, 12);
  const DAY = 86_400_000;

  it("keeps lastSyncAt (ConnectedSourceSummary field) as a day age", () => {
    const summary = summarizeConnectedSources(
      [{ source: "google_calendar", status: "connected", connectedAt: NOW - 30 * DAY, lastSyncAt: NOW - 2 * DAY, observations: 2 }],
      NOW,
    ) as Array<Record<string, unknown>>;
    expect(summary[0]?.lastSyncAt).toBe("2 days ago");
    expect(summary[0]?.connectedAt).toBe("28 days ago");
  });
});
