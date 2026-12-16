import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("activitywatch timers and timeneye timesheets read as gig skills like react", () => {
  expect(gig("activitywatch")).toMatchObject({ category: "writing_ops", skills: ["activitywatch"] });
  expect(gig("activitywatch timers")).toMatchObject({ category: "writing_ops", skills: ["activitywatch"] });
  expect(gig("timeneye")).toMatchObject({ category: "writing_ops", skills: ["timeneye"] });
  expect(gig("activitywatch timers and timeneye timesheets")).toMatchObject({ category: "writing_ops", skills: ["activitywatch", "timeneye"] });
  expect(gig("need activitywatch timers but jibble is not required")).toMatchObject({ category: "writing_ops", skills: ["activitywatch"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("copywriter")).toMatchObject({ category: "writing_ops", skills: ["copywriting"] });
  expect(gig("activitywatch timers not required").category).toBeUndefined();
  expect(gig("activitywatch timers not required").skills).toBeUndefined();
  expect(gig("declined timeneye timesheets").category).toBeUndefined();
  expect(gig("declined timeneye timesheets").skills).toBeUndefined();
  expect(gig("activitywatch timers are not required").category).toBeUndefined();
  expect(gig("activitywatch timers are not required").skills).toBeUndefined();
  expect(gig("timeneye timesheets are not needed").category).toBeUndefined();
  expect(gig("timeneye timesheets are not needed").skills).toBeUndefined();
  expect(gig("declined the timeneye timesheets").category).toBeUndefined();
  expect(gig("declined the timeneye timesheets").skills).toBeUndefined();
  expect(gig("activitywatch timers declined").category).toBeUndefined();
  expect(gig("activitywatch timers declined").skills).toBeUndefined();
  expect(gig("timeneye timesheets rejected").category).toBeUndefined();
  expect(gig("timeneye timesheets rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("activitywatch timers not necessary").category).toBeUndefined();
  expect(gig("activitywatch timers not necessary").skills).toBeUndefined();
  expect(gig("timeneye timesheets are unnecessary").category).toBeUndefined();
  expect(gig("timeneye timesheets are unnecessary").skills).toBeUndefined();
  expect(gig("activitywatch timers will not be needed").category).toBeUndefined();
  expect(gig("activitywatch timers will not be needed").skills).toBeUndefined();
  expect(gig("timeneye timesheets won't be needed").category).toBeUndefined();
  expect(gig("timeneye timesheets won't be needed").skills).toBeUndefined();
  expect(gig("activitywatch timers, not required").category).toBeUndefined();
  expect(gig("activitywatch timers, not required").skills).toBeUndefined();
  expect(gig("timeneye timesheets; not needed").category).toBeUndefined();
  expect(gig("timeneye timesheets; not needed").skills).toBeUndefined();
  expect(gig("activitywatch timers and timeneye timesheets are not required").category).toBeUndefined();
  expect(gig("activitywatch timers and timeneye timesheets are not required").skills).toBeUndefined();
  expect(gig("timeneye timesheets and activitywatch timers are not needed").category).toBeUndefined();
  expect(gig("timeneye timesheets and activitywatch timers are not needed").skills).toBeUndefined();
  expect(gig("need activitywatch timers but jibble is not necessary")).toMatchObject({ category: "writing_ops", skills: ["activitywatch"] });
  expect(gig("need activitywatch timers but timeneye timesheets is not required")).toMatchObject({ category: "writing_ops", skills: ["activitywatch"] });
});
