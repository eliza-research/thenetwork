import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("propelauth organizations and betterauth sessions read as gig skills like react", () => {
  expect(gig("propelauth")).toMatchObject({ category: "dev_design", skills: ["propelauth"] });
  expect(gig("propelauth organizations")).toMatchObject({ category: "dev_design", skills: ["propelauth"] });
  expect(gig("betterauth")).toMatchObject({ category: "dev_design", skills: ["betterauth"] });
  expect(gig("propelauth users and betterauth sessions")).toMatchObject({ category: "dev_design", skills: ["propelauth", "betterauth"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("propelauth organizations not required").category).toBeUndefined();
  expect(gig("propelauth organizations not required").skills).toBeUndefined();
  expect(gig("rejected betterauth sessions").category).toBeUndefined();
  expect(gig("rejected betterauth sessions").skills).toBeUndefined();
});
