import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("mithriljs apps and knockoutjs apps read as gig skills like react", () => {
  expect(gig("mithriljs")).toMatchObject({ category: "dev_design", skills: ["mithriljs"] });
  expect(gig("mithriljs apps")).toMatchObject({ category: "dev_design", skills: ["mithriljs"] });
  expect(gig("knockoutjs")).toMatchObject({ category: "dev_design", skills: ["knockoutjs"] });
  expect(gig("mithriljs sites and knockoutjs apps")).toMatchObject({ category: "dev_design", skills: ["mithriljs", "knockoutjs"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
