import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("fastapi and spring boot read as gig skills like python", () => {
  expect(gig("fastapi")).toMatchObject({ category: "dev_design", skills: ["fastapi"] });
  expect(gig("spring boot")).toMatchObject({ category: "dev_design", skills: ["spring boot"] });
  expect(gig("fastapi and spring boot")).toMatchObject({ category: "dev_design", skills: ["fastapi", "spring boot"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("python developer")).toMatchObject({ category: "dev_design", skills: ["python"] });
  expect(gig("spring cleaning help").skills).toBeUndefined();
});
