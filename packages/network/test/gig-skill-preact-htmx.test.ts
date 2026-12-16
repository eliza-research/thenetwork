import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("preact apps and htmx apps read as gig skills like react", () => {
  expect(gig("preact")).toMatchObject({ category: "dev_design", skills: ["preact"] });
  expect(gig("preact apps")).toMatchObject({ category: "dev_design", skills: ["preact"] });
  expect(gig("htmx")).toMatchObject({ category: "dev_design", skills: ["htmx"] });
  expect(gig("preact sites and htmx apps")).toMatchObject({ category: "dev_design", skills: ["preact", "htmx"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
