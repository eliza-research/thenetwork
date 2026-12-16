import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("zeplin and invision app read as gig skills like figma", () => {
  expect(gig("zeplin")).toMatchObject({ category: "dev_design", skills: ["zeplin"] });
  expect(gig("invision app")).toMatchObject({ category: "dev_design", skills: ["invision"] });
  expect(gig("invision prototypes")).toMatchObject({ category: "dev_design", skills: ["invision"] });
  expect(gig("zeplin and invision app")).toMatchObject({ category: "dev_design", skills: ["zeplin", "invision"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
  expect(gig("invision").skills).toBeUndefined();
});
