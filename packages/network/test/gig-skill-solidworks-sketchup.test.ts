import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("solidworks and sketchup read as gig skills like figma, without the word designer", () => {
  expect(gig("solidworks")).toMatchObject({ category: "dev_design", skills: ["solidworks"] });
  expect(gig("sketchup")).toMatchObject({ category: "dev_design", skills: ["sketchup"] });
  expect(gig("solidworks and sketchup")).toMatchObject({ category: "dev_design", skills: ["solidworks", "sketchup"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
  expect(gig("sketch up a logo").skills).toBeUndefined();
});
