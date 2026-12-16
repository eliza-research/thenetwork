import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("uxpin prototypes and storybook components read as gig skills like figma", () => {
  expect(gig("uxpin")).toMatchObject({ category: "dev_design", skills: ["uxpin"] });
  expect(gig("uxpin prototypes")).toMatchObject({ category: "dev_design", skills: ["uxpin"] });
  expect(gig("storybook components")).toMatchObject({ category: "dev_design", skills: ["storybook"] });
  expect(gig("storybook story")).toMatchObject({ category: "dev_design", skills: ["storybook"] });
  expect(gig("uxpin wireframes and storybook stories")).toMatchObject({ category: "dev_design", skills: ["uxpin", "storybook"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
  expect(gig("storybook").skills).toBeUndefined();
});
