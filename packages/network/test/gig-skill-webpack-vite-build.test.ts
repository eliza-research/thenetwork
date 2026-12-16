import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("webpack configs and vite builds read as gig skills like react", () => {
  expect(gig("webpack")).toMatchObject({ category: "dev_design", skills: ["webpack"] });
  expect(gig("webpack configs")).toMatchObject({ category: "dev_design", skills: ["webpack"] });
  expect(gig("vite build")).toMatchObject({ category: "dev_design", skills: ["vite_build"] });
  expect(gig("webpack bundles and vite builds")).toMatchObject({ category: "dev_design", skills: ["webpack", "vite_build"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("vite").skills).toBeUndefined();
});
