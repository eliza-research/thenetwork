import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("solidjs apps and qwik apps read as gig skills like react", () => {
  expect(gig("solidjs")).toMatchObject({ category: "dev_design", skills: ["solidjs"] });
  expect(gig("solidjs apps")).toMatchObject({ category: "dev_design", skills: ["solidjs"] });
  expect(gig("qwik")).toMatchObject({ category: "dev_design", skills: ["qwik"] });
  expect(gig("solidjs sites and qwik apps")).toMatchObject({ category: "dev_design", skills: ["solidjs", "qwik"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
