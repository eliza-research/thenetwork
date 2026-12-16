import { expect, test } from "vitest";
import { gigSlotAnswer, isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a newsagent gig reads as event_staff like a hostess or server gig", () => {
  expect(parseGigPosting("post a gig: need a newsagent in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 newsagents in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a hostess in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the counted newsagent request determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 1 newsagent, $50/hr, Brooklyn")).toMatchObject({ category: "event_staff", slots: 1 });
  expect(parseGigPosting("post a gig: need two newsagents in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(gigSlotAnswer("2 newsagents")).toBe(2);
  expect(gigSlotAnswer("two newsagents")).toBe(2);
});

test("a refused newsagent never supplies the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a newsagent")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no newsagents needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two newsagents, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: need a tutor for newsagents").category).toBe("tutoring");
});

test("a newsagent request starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("need a newsagent in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two newsagents in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a newsagent?")).toBe(false);
  expect(isGigCommand("We don't need a newsagent in Brooklyn, $50/hr")).toBe(false);
});

test("a newsagent lookalike does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a newsagentx in Brooklyn, $50/hr").category).toBeUndefined();
});
