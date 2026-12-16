import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("markdownlint configs and commitlint checks read as gig skills like react", () => {
  expect(gig("markdownlint")).toMatchObject({ category: "dev_design", skills: ["markdownlint"] });
  expect(gig("markdownlint configs")).toMatchObject({ category: "dev_design", skills: ["markdownlint"] });
  expect(gig("commitlint")).toMatchObject({ category: "dev_design", skills: ["commitlint"] });
  expect(gig("markdownlint checks and commitlint configs")).toMatchObject({ category: "dev_design", skills: ["markdownlint", "commitlint"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
