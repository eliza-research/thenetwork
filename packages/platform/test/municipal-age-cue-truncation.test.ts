import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const FILLER =
  "Join neighbors for an evening of board games, music, crafts and conversation at the recreation center. ".repeat(3);

function row(description: string) {
  return {
    guid: "evt-1",
    title: "Community Game Night",
    description,
    location: "Central Recreation Center",
    starttime: new Date(NOW + 2 * 86_400_000).toISOString(),
    link: "https://www.nycgovparks.org/events/evt-1",
  };
}

describe("municipal age/alcohol screening vs summary truncation", () => {
  test("a 21+ cue beyond the 220-char summary is not vetted all-ages", () => {
    const parsed = parseMunicipalOpenDataRows(
      [row(`${FILLER}Please note: this session is strictly 21+ only, photo ID required at the door.`)],
      "nyc",
      NOW,
      10,
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.summary.length).toBeLessThanOrEqual(220);
    expect(parsed[0]!.vettedAllAges).toBe(false);
    expect(parsed[0]!.tags).not.toContain("all_ages");
  });

  test("an alcohol cue beyond the 220-char summary is not vetted all-ages", () => {
    const parsed = parseMunicipalOpenDataRows(
      [row(`${FILLER}The evening closes with a wine tasting led by a local sommelier.`)],
      "nyc",
      NOW,
      10,
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.vettedAllAges).toBe(false);
  });

  test("a genuinely all-ages event is still vetted", () => {
    const parsed = parseMunicipalOpenDataRows(
      [row(`${FILLER}All ages welcome; children must bring a grown-up.`)],
      "nyc",
      NOW,
      10,
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.vettedAllAges).toBe(true);
  });
});
