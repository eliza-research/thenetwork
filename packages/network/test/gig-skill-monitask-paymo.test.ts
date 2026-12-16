import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("monitask timers and paymo timesheets read as gig skills like react", () => {
  expect(gig("monitask")).toMatchObject({ category: "writing_ops", skills: ["monitask"] });
  expect(gig("monitask timers")).toMatchObject({ category: "writing_ops", skills: ["monitask"] });
  expect(gig("paymo")).toMatchObject({ category: "writing_ops", skills: ["paymo"] });
  expect(gig("monitask timers and paymo timesheets")).toMatchObject({ category: "writing_ops", skills: ["monitask", "paymo"] });
  expect(gig("need monitask timers but jibble is not required")).toMatchObject({ category: "writing_ops", skills: ["monitask"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("copywriter")).toMatchObject({ category: "writing_ops", skills: ["copywriting"] });
  expect(gig("monitask timers not required").category).toBeUndefined();
  expect(gig("monitask timers not required").skills).toBeUndefined();
  expect(gig("declined paymo timesheets").category).toBeUndefined();
  expect(gig("declined paymo timesheets").skills).toBeUndefined();
  expect(gig("monitask timers are not required").category).toBeUndefined();
  expect(gig("monitask timers are not required").skills).toBeUndefined();
  expect(gig("paymo timesheets are not needed").category).toBeUndefined();
  expect(gig("paymo timesheets are not needed").skills).toBeUndefined();
  expect(gig("declined the paymo timesheets").category).toBeUndefined();
  expect(gig("declined the paymo timesheets").skills).toBeUndefined();
  expect(gig("monitask timers declined").category).toBeUndefined();
  expect(gig("monitask timers declined").skills).toBeUndefined();
  expect(gig("paymo timesheets rejected").category).toBeUndefined();
  expect(gig("paymo timesheets rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
