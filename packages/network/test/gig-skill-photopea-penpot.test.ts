import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("photopea and penpot read as gig skills like figma", () => {
  expect(gig("photopea")).toMatchObject({ category: "dev_design", skills: ["photopea"] });
  expect(gig("photopea graphics")).toMatchObject({ category: "dev_design", skills: ["photopea"] });
  expect(gig("penpot")).toMatchObject({ category: "dev_design", skills: ["penpot"] });
  expect(gig("photopea images and penpot prototypes")).toMatchObject({ category: "dev_design", skills: ["photopea", "penpot"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
});
