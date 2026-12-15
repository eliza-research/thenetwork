import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeJourneyReport, type JourneySimSummary } from "../src/journeys/report.ts";
import { emptyJourneyTelemetry } from "../src/journeys/rubric.ts";

describe("journey report redaction", () => {
  it("journey report artifacts redact contacts outside the sample trajectories too", async () => {
    const summary: JourneySimSummary = {
      seed: 42,
      mode: "offline",
      elapsedMs: 1,
      digest: "abc",
      cohortCount: 1,
      stylesCovered: 1,
      ageBracketsCovered: 1,
      clarityBandsCovered: 1,
      strataCovered: 1,
      channelsCovered: 1,
      passedJourneys: 0,
      totalJourneys: 1,
      totalLeaks: 1,
      totalRankingLeaks: 0,
      telemetry: emptyJourneyTelemetry(),
      llmGradedCount: 0,
      llmRubricPassCount: 0,
      outcomes: [
        {
          id: "j1",
          category: "channel_surface",
          channel: "imessage_sms",
          title: "reach sam@example.com",
          pass: false,
          leakCount: 1,
          rankingLeakCount: 0,
          summary: "leaked sam@example.com / 415-555-0132",
          checks: [{ name: "contact", pass: false, detail: "called 415-555-0132" }],
          transcript: [
            {
              atMs: 0,
              from: "Eliza",
              to: "Sam",
              channel: "imessage_sms",
              text: "mail sam@example.com or 415-555-0132",
            },
          ],
        },
      ],
    };
    const dir = await mkdtemp(join(tmpdir(), "journey-report-"));
    const mdPath = join(dir, "report.md");
    await writeJourneyReport(summary, { command: "sim journeys" }, mdPath);
    const md = await readFile(mdPath, "utf8");
    const json = await readFile(join(dir, "report.json"), "utf8");
    for (const artifact of [md, json]) {
      expect(artifact).not.toContain("sam@example.com");
      expect(artifact).not.toContain("415-555-0132");
      expect(artifact).toContain("[redacted-email]");
      expect(artifact).toContain("[redacted-phone]");
    }
    const parsed = JSON.parse(json) as { summary: JourneySimSummary };
    expect(parsed.summary.outcomes[0]?.id).toBe("j1");
    expect(parsed.summary.outcomes[0]?.transcript[0]?.from).toBe("Eliza");
  });
});
