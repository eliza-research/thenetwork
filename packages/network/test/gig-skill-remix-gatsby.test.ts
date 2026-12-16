import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("remix framework and gatsby sites read as gig skills like react", () => {
  expect(gig("remix framework")).toMatchObject({ category: "dev_design", skills: ["remix"] });
  expect(gig("remix apps")).toMatchObject({ category: "dev_design", skills: ["remix"] });
  expect(gig("gatsby sites")).toMatchObject({ category: "dev_design", skills: ["gatsby"] });
  expect(gig("remix apps and gatsby framework")).toMatchObject({ category: "dev_design", skills: ["remix", "gatsby"] });
  expect(gig("remix sites")).toMatchObject({ category: "dev_design", skills: ["remix"] });
  expect(gig("gatsby apps")).toMatchObject({ category: "dev_design", skills: ["gatsby"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("remix").skills).toBeUndefined();
  expect(gig("gatsby").skills).toBeUndefined();
});
