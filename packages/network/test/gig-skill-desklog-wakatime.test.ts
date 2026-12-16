import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("desklog timers and wakatime timesheets read as gig skills like react", () => {
  expect(gig("desklog")).toMatchObject({ category: "writing_ops", skills: ["desklog"] });
  expect(gig("desklog timers")).toMatchObject({ category: "writing_ops", skills: ["desklog"] });
  expect(gig("wakatime")).toMatchObject({ category: "writing_ops", skills: ["wakatime"] });
  expect(gig("desklog timers and wakatime timesheets")).toMatchObject({ category: "writing_ops", skills: ["desklog", "wakatime"] });
  expect(gig("need desklog timers but jibble is not required")).toMatchObject({ category: "writing_ops", skills: ["desklog"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("copywriter")).toMatchObject({ category: "writing_ops", skills: ["copywriting"] });
  expect(gig("desklog timers not required").category).toBeUndefined();
  expect(gig("desklog timers not required").skills).toBeUndefined();
  expect(gig("declined wakatime timesheets").category).toBeUndefined();
  expect(gig("declined wakatime timesheets").skills).toBeUndefined();
  expect(gig("desklog timers are not required").category).toBeUndefined();
  expect(gig("desklog timers are not required").skills).toBeUndefined();
  expect(gig("wakatime timesheets are not needed").category).toBeUndefined();
  expect(gig("wakatime timesheets are not needed").skills).toBeUndefined();
  expect(gig("declined the wakatime timesheets").category).toBeUndefined();
  expect(gig("declined the wakatime timesheets").skills).toBeUndefined();
  expect(gig("desklog timers declined").category).toBeUndefined();
  expect(gig("desklog timers declined").skills).toBeUndefined();
  expect(gig("wakatime timesheets rejected").category).toBeUndefined();
  expect(gig("wakatime timesheets rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("desklog timers, not required").category).toBeUndefined();
  expect(gig("desklog timers, not required").skills).toBeUndefined();
  expect(gig("desklog timers will not be required").category).toBeUndefined();
  expect(gig("desklog timers will not be required").skills).toBeUndefined();
  expect(gig("wakatime timesheets, not needed").category).toBeUndefined();
  expect(gig("wakatime timesheets, not needed").skills).toBeUndefined();
  expect(gig("desklog timers; not required").category).toBeUndefined();
  expect(gig("desklog timers; not required").skills).toBeUndefined();
  expect(gig("desklog timers, wakatime timesheets")).toMatchObject({ category: "writing_ops", skills: ["desklog", "wakatime"] });
  expect(gig("need desklog timers, but jibble is not required")).toMatchObject({ category: "writing_ops", skills: ["desklog"] });
});
