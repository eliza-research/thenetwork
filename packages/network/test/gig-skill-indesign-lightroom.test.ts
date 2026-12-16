import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("indesign reads as a dev_design gig skill like figma and lightroom as a photography gig skill", () => {
  expect(gig("indesign")).toMatchObject({ category: "dev_design", skills: ["indesign"] });
  expect(gig("adobe indesign")).toMatchObject({ category: "dev_design", skills: ["indesign"] });
  expect(gig("lightroom")).toMatchObject({ category: "photography", skills: ["lightroom"] });
  expect(gig("adobe lightroom")).toMatchObject({ category: "photography", skills: ["lightroom"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
  expect(gig("a light room with big windows").skills).toBeUndefined();
});
