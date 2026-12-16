import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("alpinejs apps and emberjs apps read as gig skills like react", () => {
  expect(gig("alpinejs")).toMatchObject({ category: "dev_design", skills: ["alpinejs"] });
  expect(gig("alpinejs apps")).toMatchObject({ category: "dev_design", skills: ["alpinejs"] });
  expect(gig("emberjs")).toMatchObject({ category: "dev_design", skills: ["emberjs"] });
  expect(gig("alpinejs sites and emberjs apps")).toMatchObject({ category: "dev_design", skills: ["alpinejs", "emberjs"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
