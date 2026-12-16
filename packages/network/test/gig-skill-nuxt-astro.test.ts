import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("nuxt and astro framework read as gig skills like react", () => {
  expect(gig("nuxt")).toMatchObject({ category: "dev_design", skills: ["nuxt"] });
  expect(gig("nuxt apps")).toMatchObject({ category: "dev_design", skills: ["nuxt"] });
  expect(gig("astro framework")).toMatchObject({ category: "dev_design", skills: ["astro"] });
  expect(gig("nuxt apps and astro sites")).toMatchObject({ category: "dev_design", skills: ["nuxt", "astro"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("astro").skills).toBeUndefined();
});
