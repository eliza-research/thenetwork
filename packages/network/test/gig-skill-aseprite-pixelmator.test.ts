import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("aseprite and pixelmator read as creative gig skills like graphic design", () => {
  expect(gig("aseprite")).toMatchObject({ category: "creative", skills: ["aseprite"] });
  expect(gig("aseprite sprites")).toMatchObject({ category: "creative", skills: ["aseprite"] });
  expect(gig("pixelmator")).toMatchObject({ category: "creative", skills: ["pixelmator"] });
  expect(gig("aseprite pixel art and pixelmator graphics")).toMatchObject({ category: "creative", skills: ["aseprite", "pixelmator"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("graphic design")).toMatchObject({ category: "creative", skills: ["design"] });
});
