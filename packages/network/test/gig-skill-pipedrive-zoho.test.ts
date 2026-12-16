import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("pipedrive and zoho crm read as writing_ops gig skills like data entry", () => {
  expect(gig("pipedrive")).toMatchObject({ category: "writing_ops", skills: ["pipedrive"] });
  expect(gig("zoho crm")).toMatchObject({ category: "writing_ops", skills: ["zoho"] });
  expect(gig("pipedrive and zoho books")).toMatchObject({ category: "writing_ops", skills: ["pipedrive", "zoho"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("data entry").category).toBe("writing_ops");
  expect(gig("bookkeeper").category).toBe("writing_ops");
});
