import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("babel configs and mikroorm entities read as gig skills like react", () => {
  expect(gig("babel configs")).toMatchObject({ category: "dev_design", skills: ["babel"] });
  expect(gig("babel plugins")).toMatchObject({ category: "dev_design", skills: ["babel"] });
  expect(gig("mikroorm")).toMatchObject({ category: "dev_design", skills: ["mikroorm"] });
  expect(gig("babel presets and mikroorm entities")).toMatchObject({ category: "dev_design", skills: ["babel", "mikroorm"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("babel").skills).toBeUndefined();
});
