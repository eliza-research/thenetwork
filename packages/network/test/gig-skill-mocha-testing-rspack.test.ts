import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("mocha tests and rspack configs read as gig skills like react", () => {
  expect(gig("mocha testing")).toMatchObject({ category: "dev_design", skills: ["mocha_testing"] });
  expect(gig("mocha tests")).toMatchObject({ category: "dev_design", skills: ["mocha_testing"] });
  expect(gig("rspack")).toMatchObject({ category: "dev_design", skills: ["rspack"] });
  expect(gig("mocha tests and rspack bundles")).toMatchObject({ category: "dev_design", skills: ["mocha_testing", "rspack"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("mocha").skills).toBeUndefined();
});
