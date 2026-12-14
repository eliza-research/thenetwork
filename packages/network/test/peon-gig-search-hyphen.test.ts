import { describe, expect, test } from "vitest";
import { peonGigSearchCommand } from "../service/peon-gig-search.ts";

describe("peon gig search hyphenated terms", () => {
  test("reads hyphenated category, mode, area and skill spellings", () => {
    expect(peonGigSearchCommand(
      "peon gig search general-task; mode in-person; areas jersey-city; skills video-editing",
    )).toEqual({
      kind: "draft",
      terms: {
        categories: ["general_task"],
        modes: ["onsite"],
        areas: ["jersey_city"],
        skills: ["video_editing"],
      },
    });
  });

  test("still reads the spaced spellings", () => {
    expect(peonGigSearchCommand(
      "peon gig search general task; mode in person; areas jersey city; skills video editing",
    )).toEqual({
      kind: "draft",
      terms: {
        categories: ["general_task"],
        modes: ["onsite"],
        areas: ["jersey_city"],
        skills: ["video_editing"],
      },
    });
  });
});
