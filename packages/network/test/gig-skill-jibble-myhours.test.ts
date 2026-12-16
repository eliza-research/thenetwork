import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("jibble timesheets and myhours timers read as ops gig skills like copywriter", () => {
  expect(gig("jibble")).toMatchObject({ category: "writing_ops", skills: ["jibble"] });
  expect(gig("jibble timesheets")).toMatchObject({ category: "writing_ops", skills: ["jibble"] });
  expect(gig("myhours")).toMatchObject({ category: "writing_ops", skills: ["myhours"] });
  expect(gig("jibble attendance and myhours timers")).toMatchObject({ category: "writing_ops", skills: ["jibble", "myhours"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("copywriter")).toMatchObject({ category: "writing_ops", skills: ["copywriting"] });
  expect(gig("jibble timesheets not required").category).toBeUndefined();
  expect(gig("jibble timesheets not required").skills).toBeUndefined();
  expect(gig("rejected myhours timers").category).toBeUndefined();
  expect(gig("rejected myhours timers").skills).toBeUndefined();
  expect(gig("jibble timesheets are not required").category).toBeUndefined();
  expect(gig("jibble timesheets are not required").skills).toBeUndefined();
  expect(gig("myhours timers are not needed").category).toBeUndefined();
  expect(gig("myhours timers are not needed").skills).toBeUndefined();
  expect(gig("declined the myhours timers").category).toBeUndefined();
  expect(gig("declined the myhours timers").skills).toBeUndefined();
});
