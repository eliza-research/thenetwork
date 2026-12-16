import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("autocad and revit read as gig skills like figma, without the word designer", () => {
  expect(gig("autocad")).toMatchObject({ category: "dev_design", skills: ["autocad"] });
  expect(gig("revit")).toMatchObject({ category: "dev_design", skills: ["revit"] });
  expect(gig("autocad drafting")).toMatchObject({ category: "dev_design", skills: ["autocad"] });
  expect(gig("autocad and revit")).toMatchObject({ category: "dev_design", skills: ["autocad", "revit"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
  expect(gig("react developer")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
