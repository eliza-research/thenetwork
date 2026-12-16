import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("cinema 4d and zbrush read as gig skills like figma, without the word designer", () => {
  expect(gig("cinema 4d")).toMatchObject({ category: "dev_design", skills: ["cinema 4d"] });
  expect(gig("cinema4d")).toMatchObject({ category: "dev_design", skills: ["cinema 4d"] });
  expect(gig("zbrush")).toMatchObject({ category: "dev_design", skills: ["zbrush"] });
  expect(gig("cinema 4d and zbrush")).toMatchObject({ category: "dev_design", skills: ["cinema 4d", "zbrush"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
  expect(gig("cinema tickets").skills).toBeUndefined();
});
