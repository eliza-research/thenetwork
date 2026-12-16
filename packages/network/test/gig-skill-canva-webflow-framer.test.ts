import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("canva, webflow, and framer website read as gig skills like figma, without the word designer", () => {
  expect(gig("canva")).toMatchObject({ category: "dev_design", skills: ["canva"] });
  expect(gig("webflow")).toMatchObject({ category: "dev_design", skills: ["webflow"] });
  expect(gig("framer website")).toMatchObject({ category: "dev_design", skills: ["framer"] });
  expect(gig("canva and webflow")).toMatchObject({ category: "dev_design", skills: ["canva", "webflow"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
  expect(gig("picture framer for gallery frames").skills).toBeUndefined();
});
