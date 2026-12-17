import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

const NOW_MS = Date.parse("2026-12-17T00:00:00Z");

const row = (event_id: string, event_name: string, description: string) => ({
  event_id,
  event_name,
  description,
  location: "Bryant Park",
  start_time: "2026-12-20T15:00:00Z",
});

describe("parseMunicipalOpenDataRows online screen", () => {
  test("an in-person virtual reality event is not an online event", () => {
    const parsed = parseMunicipalOpenDataRows(
      [
        row("vr-1", "Virtual Reality Expo", "Try headsets and demos in the park pavilion."),
        row("vr-2", "Virtual-Reality Workshop", "Build a first VR scene with loaner headsets."),
      ],
      "nyc",
      NOW_MS,
      10,
    );
    expect(parsed.map(c => c.title)).toEqual(["Virtual Reality Expo", "Virtual-Reality Workshop"]);
  });

  test("a genuinely virtual event is still screened out", () => {
    const parsed = parseMunicipalOpenDataRows(
      [
        row("on-1", "Virtual Sketch Class", "Join from home; materials list by email."),
        row("on-2", "Online Book Club", "Discussion over video chat."),
      ],
      "nyc",
      NOW_MS,
      10,
    );
    expect(parsed).toEqual([]);
  });
});
