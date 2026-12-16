import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("biome lint configs and oxlint checks read as gig skills like react", () => {
  expect(gig("biome lint")).toMatchObject({ category: "dev_design", skills: ["biome_lint"] });
  expect(gig("biome configs")).toMatchObject({ category: "dev_design", skills: ["biome_lint"] });
  expect(gig("oxlint")).toMatchObject({ category: "dev_design", skills: ["oxlint"] });
  expect(gig("biome checks and oxlint configs")).toMatchObject({ category: "dev_design", skills: ["biome_lint", "oxlint"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("biome").skills).toBeUndefined();
});
