import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("axure wireframes and balsamiq wireframes read as gig skills like figma", () => {
  expect(gig("axure")).toMatchObject({ category: "dev_design", skills: ["axure"] });
  expect(gig("axure wireframes")).toMatchObject({ category: "dev_design", skills: ["axure"] });
  expect(gig("balsamiq wireframes")).toMatchObject({ category: "dev_design", skills: ["balsamiq"] });
  expect(gig("axure prototypes and balsamiq mockups")).toMatchObject({ category: "dev_design", skills: ["axure", "balsamiq"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
});
