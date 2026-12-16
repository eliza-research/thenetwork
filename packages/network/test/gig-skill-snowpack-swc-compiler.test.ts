import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("snowpack configs and swc builds read as gig skills like react", () => {
  expect(gig("snowpack")).toMatchObject({ category: "dev_design", skills: ["snowpack"] });
  expect(gig("snowpack configs")).toMatchObject({ category: "dev_design", skills: ["snowpack"] });
  expect(gig("swc compiler")).toMatchObject({ category: "dev_design", skills: ["swc_compiler"] });
  expect(gig("snowpack builds and swc configs")).toMatchObject({ category: "dev_design", skills: ["snowpack", "swc_compiler"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("swc").skills).toBeUndefined();
});
