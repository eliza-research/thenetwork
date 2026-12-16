import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("jira and confluence workspace read as writing_ops gig skills like data entry", () => {
  expect(gig("jira")).toMatchObject({ category: "writing_ops", skills: ["jira"] });
  expect(gig("confluence workspace")).toMatchObject({ category: "writing_ops", skills: ["confluence"] });
  expect(gig("confluence pages")).toMatchObject({ category: "writing_ops", skills: ["confluence"] });
  expect(gig("jira and confluence wiki")).toMatchObject({ category: "writing_ops", skills: ["jira", "confluence"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("data entry").category).toBe("writing_ops");
  expect(gig("the confluence of two rivers").skills).toBeUndefined();
});
