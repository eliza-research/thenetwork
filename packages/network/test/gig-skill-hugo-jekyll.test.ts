import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("hugo sites and jekyll sites read as gig skills like react", () => {
  expect(gig("hugo site")).toMatchObject({ category: "dev_design", skills: ["hugo"] });
  expect(gig("hugo sites")).toMatchObject({ category: "dev_design", skills: ["hugo"] });
  expect(gig("jekyll")).toMatchObject({ category: "dev_design", skills: ["jekyll"] });
  expect(gig("hugo themes and jekyll sites")).toMatchObject({ category: "dev_design", skills: ["hugo", "jekyll"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("hugo").skills).toBeUndefined();
});
