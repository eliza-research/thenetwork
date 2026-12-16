import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("adobe animate and krita read as creative gig skills like graphic design", () => {
  expect(gig("adobe animate")).toMatchObject({ category: "creative", skills: ["adobe_animate"] });
  expect(gig("adobe animate animations")).toMatchObject({ category: "creative", skills: ["adobe_animate"] });
  expect(gig("krita")).toMatchObject({ category: "creative", skills: ["krita"] });
  expect(gig("adobe animate and krita")).toMatchObject({ category: "creative", skills: ["adobe_animate", "krita"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("graphic design")).toMatchObject({ category: "creative", skills: ["design"] });
  expect(gig("animate a logo").skills).toBeUndefined();
});
