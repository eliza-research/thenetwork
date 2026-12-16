import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("archicad and fusion 360 read as gig skills like figma, without the word designer", () => {
  expect(gig("archicad")).toMatchObject({ category: "dev_design", skills: ["archicad"] });
  expect(gig("fusion 360")).toMatchObject({ category: "dev_design", skills: ["fusion_360"] });
  expect(gig("fusion360")).toMatchObject({ category: "dev_design", skills: ["fusion_360"] });
  expect(gig("archicad and fusion 360")).toMatchObject({ category: "dev_design", skills: ["archicad", "fusion_360"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
  expect(gig("fusion cuisine").skills).toBeUndefined();
});
