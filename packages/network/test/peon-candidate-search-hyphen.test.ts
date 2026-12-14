import { describe, expect, test } from "vitest";
import { peonSearchCommand } from "../service/peon-candidate-search.ts";

describe("peon candidate search hyphenated terms", () => {
  test("reads hyphenated role, area, skill and type spellings", () => {
    expect(peonSearchCommand(
      "peon job search software-engineer; level 3; minimum $100k; mode onsite; areas jersey-city; skills machine-learning=3; type full-time",
    )).toEqual({
      kind: "draft",
      terms: {
        role: "software_engineer",
        level: 3,
        floorCents: 10_000_000,
        modes: ["onsite"],
        areas: ["jersey_city"],
        skills: [{ id: "machine_learning", level: 3 }],
        exclude: [],
        jobType: "full_time",
      },
    });
  });

  test("still reads the spaced spellings", () => {
    expect(peonSearchCommand(
      "peon job search software engineer; level 3; minimum $100k; mode onsite; areas jersey city; skills machine learning=3; type full time",
    )).toEqual({
      kind: "draft",
      terms: {
        role: "software_engineer",
        level: 3,
        floorCents: 10_000_000,
        modes: ["onsite"],
        areas: ["jersey_city"],
        skills: [{ id: "machine_learning", level: 3 }],
        exclude: [],
        jobType: "full_time",
      },
    });
  });
});
