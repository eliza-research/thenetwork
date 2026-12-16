import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("aws and vercel read as gig skills like react, without the word developer", () => {
  expect(gig("aws")).toMatchObject({ category: "dev_design", skills: ["aws"] });
  expect(gig("amazon web services")).toMatchObject({ category: "dev_design", skills: ["aws"] });
  expect(gig("vercel")).toMatchObject({ category: "dev_design", skills: ["vercel"] });
  expect(gig("aws and vercel")).toMatchObject({ category: "dev_design", skills: ["aws", "vercel"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react developer")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("shopify")).toMatchObject({ category: "dev_design", skills: ["shopify"] });
});
