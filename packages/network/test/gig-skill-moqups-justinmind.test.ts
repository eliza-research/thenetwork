import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("moqups wireframes and justinmind prototypes read as gig skills like figma", () => {
  expect(gig("moqups")).toMatchObject({ category: "dev_design", skills: ["moqups"] });
  expect(gig("moqups wireframes")).toMatchObject({ category: "dev_design", skills: ["moqups"] });
  expect(gig("justinmind")).toMatchObject({ category: "dev_design", skills: ["justinmind"] });
  expect(gig("moqups mockups and justinmind prototypes")).toMatchObject({ category: "dev_design", skills: ["moqups", "justinmind"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
});
