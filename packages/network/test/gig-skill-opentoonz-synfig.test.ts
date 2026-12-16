import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("opentoonz and synfig read as creative gig skills like graphic design", () => {
  expect(gig("opentoonz")).toMatchObject({ category: "creative", skills: ["opentoonz"] });
  expect(gig("opentoonz animations")).toMatchObject({ category: "creative", skills: ["opentoonz"] });
  expect(gig("synfig")).toMatchObject({ category: "creative", skills: ["synfig"] });
  expect(gig("opentoonz animations and synfig animations")).toMatchObject({ category: "creative", skills: ["opentoonz", "synfig"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("graphic design")).toMatchObject({ category: "creative", skills: ["design"] });
});
