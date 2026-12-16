import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("toon boom harmony and tvpaint read as creative gig skills like graphic design", () => {
  expect(gig("toon boom harmony")).toMatchObject({ category: "creative", skills: ["toon_boom"] });
  expect(gig("toon boom animations")).toMatchObject({ category: "creative", skills: ["toon_boom"] });
  expect(gig("tvpaint")).toMatchObject({ category: "creative", skills: ["tvpaint"] });
  expect(gig("TV Paint animator")).toMatchObject({ category: "creative", skills: ["tvpaint"] });
  expect(gig("tv-paint animator")).toMatchObject({ category: "creative", skills: ["tvpaint"] });
  expect(gig("toon boom harmony and tvpaint")).toMatchObject({ category: "creative", skills: ["toon_boom", "tvpaint"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("graphic design")).toMatchObject({ category: "creative", skills: ["design"] });
  expect(gig("a boom box").skills).toBeUndefined();
  expect(gig("paint").skills).toBeUndefined();
});
