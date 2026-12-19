import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a stenographer gig reads as writing_ops like other transcription gigs", () => {
  expect(parseGigPosting("post a gig: need a stenographer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 stenographers in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two stenographers in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need a transcriber in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("counted stenographers start a gig, refused stenographers do not supply category or count", () => {
  expect(isGigCommand("need 2 stenographers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a stenographer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no stenographers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two stenographers, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two stenographers?")).toBe(false);
});

test("a stenographer audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three stenographers").slots).toBeUndefined();
  expect(parseGigPosting("need a stenographer to serve 12 people").slots).toBeUndefined();
});
