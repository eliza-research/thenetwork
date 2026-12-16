import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("aurelia apps and markojs apps read as gig skills like react", () => {
  expect(gig("aurelia apps")).toMatchObject({ category: "dev_design", skills: ["aurelia"] });
  expect(gig("aurelia sites")).toMatchObject({ category: "dev_design", skills: ["aurelia"] });
  expect(gig("markojs")).toMatchObject({ category: "dev_design", skills: ["markojs"] });
  expect(gig("aurelia framework and markojs sites")).toMatchObject({ category: "dev_design", skills: ["aurelia", "markojs"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("aurelia").skills).toBeUndefined();
});
