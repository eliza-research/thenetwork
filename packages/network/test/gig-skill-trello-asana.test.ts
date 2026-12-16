import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("trello and asana workspace read as writing_ops gig skills like data entry", () => {
  expect(gig("trello")).toMatchObject({ category: "writing_ops", skills: ["trello"] });
  expect(gig("asana workspace")).toMatchObject({ category: "writing_ops", skills: ["asana"] });
  expect(gig("asana projects")).toMatchObject({ category: "writing_ops", skills: ["asana"] });
  expect(gig("trello and asana tasks")).toMatchObject({ category: "writing_ops", skills: ["trello", "asana"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("data entry").category).toBe("writing_ops");
  expect(gig("a yoga asana instructor").skills).toBeUndefined();
});
