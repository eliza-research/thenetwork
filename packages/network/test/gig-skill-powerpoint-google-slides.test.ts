import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("microsoft powerpoint and google slides read as writing_ops gig skills like data entry", () => {
  expect(gig("microsoft powerpoint")).toMatchObject({ category: "writing_ops", skills: ["powerpoint"] });
  expect(gig("powerpoint presentations")).toMatchObject({ category: "writing_ops", skills: ["powerpoint"] });
  expect(gig("google slides")).toMatchObject({ category: "writing_ops", skills: ["google_slides"] });
  expect(gig("microsoft powerpoint and google slides presentations")).toMatchObject({ category: "writing_ops", skills: ["powerpoint", "google_slides"] });
  expect(gig("powerpoint")).toMatchObject({ category: "writing_ops", skills: ["powerpoint"] });
  expect(gig("powerpoint help")).toMatchObject({ category: "writing_ops", skills: ["powerpoint"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("data entry").category).toBe("writing_ops");
  expect(gig("data entry").skills).toBeUndefined();
  expect(gig("slides").skills).toBeUndefined();
});
