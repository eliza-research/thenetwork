import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("redshift render and rive app read as gig skills like figma", () => {
  expect(gig("redshift render")).toMatchObject({ category: "dev_design", skills: ["redshift_render"] });
  expect(gig("redshift renders")).toMatchObject({ category: "dev_design", skills: ["redshift_render"] });
  expect(gig("rive app")).toMatchObject({ category: "dev_design", skills: ["rive_app"] });
  expect(gig("redshift renders and rive animations")).toMatchObject({ category: "dev_design", skills: ["redshift_render", "rive_app"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
  expect(gig("redshift").skills).toBeUndefined();
  expect(gig("rive").skills).toBeUndefined();
});
