import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("eleventy sites and sveltekit apps read as gig skills like react", () => {
  expect(gig("eleventy")).toMatchObject({ category: "dev_design", skills: ["eleventy"] });
  expect(gig("eleventy sites")).toMatchObject({ category: "dev_design", skills: ["eleventy"] });
  expect(gig("sveltekit")).toMatchObject({ category: "dev_design", skills: ["sveltekit"] });
  expect(gig("eleventy themes and sveltekit apps")).toMatchObject({ category: "dev_design", skills: ["eleventy", "sveltekit"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
