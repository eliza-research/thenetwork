import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("procreate app and clip studio paint read as creative gig skills like graphic design", () => {
  expect(gig("procreate app")).toMatchObject({ category: "creative", skills: ["procreate"] });
  expect(gig("procreate illustrations")).toMatchObject({ category: "creative", skills: ["procreate"] });
  expect(gig("clip studio paint")).toMatchObject({ category: "creative", skills: ["clip_studio_paint"] });
  expect(gig("clip studio")).toMatchObject({ category: "creative", skills: ["clip_studio_paint"] });
  expect(gig("procreate drawings and clip studio paint")).toMatchObject({ category: "creative", skills: ["procreate", "clip_studio_paint"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("graphic design")).toMatchObject({ category: "creative", skills: ["design"] });
  expect(gig("procreate").skills).toBeUndefined();
  expect(gig("paper clip").skills).toBeUndefined();
});
