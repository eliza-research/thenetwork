import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("vectorworks and twinmotion read as gig skills like figma", () => {
  expect(gig("vectorworks")).toMatchObject({ category: "dev_design", skills: ["vectorworks"] });
  expect(gig("vectorworks drawings")).toMatchObject({ category: "dev_design", skills: ["vectorworks"] });
  expect(gig("twinmotion")).toMatchObject({ category: "dev_design", skills: ["twinmotion"] });
  expect(gig("vectorworks models and twinmotion renders")).toMatchObject({ category: "dev_design", skills: ["vectorworks", "twinmotion"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
});
