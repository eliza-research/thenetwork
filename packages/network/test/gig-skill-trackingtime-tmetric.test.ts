import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("trackingtime timers and tmetric timesheets read as gig skills like react", () => {
  expect(gig("trackingtime")).toMatchObject({ category: "writing_ops", skills: ["trackingtime"] });
  expect(gig("trackingtime timers")).toMatchObject({ category: "writing_ops", skills: ["trackingtime"] });
  expect(gig("tmetric")).toMatchObject({ category: "writing_ops", skills: ["tmetric"] });
  expect(gig("trackingtime timers and tmetric timesheets")).toMatchObject({ category: "writing_ops", skills: ["trackingtime", "tmetric"] });
  expect(gig("need trackingtime timers but jibble is not required")).toMatchObject({ category: "writing_ops", skills: ["trackingtime"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("copywriter")).toMatchObject({ category: "writing_ops", skills: ["copywriting"] });
  expect(gig("trackingtime timers not required").category).toBeUndefined();
  expect(gig("trackingtime timers not required").skills).toBeUndefined();
  expect(gig("declined tmetric timesheets").category).toBeUndefined();
  expect(gig("declined tmetric timesheets").skills).toBeUndefined();
  expect(gig("trackingtime timers are not required").category).toBeUndefined();
  expect(gig("trackingtime timers are not required").skills).toBeUndefined();
  expect(gig("tmetric timesheets are not needed").category).toBeUndefined();
  expect(gig("tmetric timesheets are not needed").skills).toBeUndefined();
  expect(gig("declined the tmetric timesheets").category).toBeUndefined();
  expect(gig("declined the tmetric timesheets").skills).toBeUndefined();
  expect(gig("trackingtime timers declined").category).toBeUndefined();
  expect(gig("trackingtime timers declined").skills).toBeUndefined();
  expect(gig("tmetric timesheets rejected").category).toBeUndefined();
  expect(gig("tmetric timesheets rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
