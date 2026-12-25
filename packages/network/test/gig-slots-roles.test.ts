import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a stated count of a gig role reads as slots, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 photographers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two photographers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 3 designers, $50/hr remote").slots).toBe(3);
  expect(parseGigPosting("post a gig: need two tutors in Brooklyn, $40/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 handymen in Brooklyn, $50/hr").slots).toBe(2);
});

test("role counts reach the same gig intake as mover counts", () => {
  expect(isGigCommand("need 2 photographers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two photographers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two photographers?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 movers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("counted roles retain their matching category and skills", () => {
  const photo = "need two freelance photographers in Brooklyn, $50/hr";
  expect(isGigCommand(photo)).toBe(true);
  expect(parseGigPosting(photo)).toMatchObject({ slots: 2, category: "photography", skills: ["photography"] });
  expect(parseGigPosting("need 3 designers, remote, $75/hr")).toMatchObject({
    slots: 3, category: "dev_design", skills: ["design"], mode: "remote",
  });
  expect(parseGigPosting("need 2 handymen in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(isGigCommand("need two event staff in Brooklyn")).toBe(true);
  expect(parseGigPosting("need two event staff in Brooklyn")).toMatchObject({ slots: 2, category: "event_staff" });
});

test("a role price is not a headcount and uncounted server requests keep their routing", () => {
  expect(parseGigPosting("post a gig: $75 photographer in Brooklyn").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: $ 75 photographer in Brooklyn").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: 2.5 photographers in Brooklyn").slots).toBeUndefined();
  expect(isGigCommand("need a server for my website")).toBe(false);
});

test.each([
  ["proofreaders", "writing_ops"], ["bookkeepers", "writing_ops"], ["translators", "writing_ops"],
  ["interpreters", "writing_ops"], ["transcribers", "writing_ops"], ["florists", "creative"],
  ["instructors", "tutoring"], ["hostesses", "event_staff"], ["sommeliers", "event_staff"],
  ["valets", "event_staff"], ["carpenters", "labor_moving"], ["cleaners", "labor_moving"],
  ["electricians", "labor_moving"], ["plumbers", "labor_moving"],
  ["programmers", "dev_design"], ["cameramen", "audio_video"], ["camerawomen", "audio_video"],
  ["magicians", "creative"], ["barbacks", "event_staff"], ["bouncers", "event_staff"],
  ["doormen", "event_staff"], ["doorwomen", "event_staff"], ["trainers", "tutoring"],
  ["coders", "dev_design"], ["software engineers", "dev_design"], ["security guards", "event_staff"],
  ["janitors", "labor_moving"], ["housekeepers", "labor_moving"], ["maids", "labor_moving"],
  ["gardeners", "labor_moving"], ["landscapers", "labor_moving"], ["groundskeepers", "labor_moving"],
  ["locksmiths", "labor_moving"], ["arborists", "labor_moving"], ["barbers", "creative"],
  ["hairdressers", "creative"], ["tailors", "creative"], ["seamstresses", "creative"],
  ["roofers", "labor_moving"], ["welders", "labor_moving"], ["mechanics", "labor_moving"],
  ["chauffeurs", "event_staff"], ["ushers", "event_staff"], ["masons", "labor_moving"],
  ["bricklayers", "labor_moving"], ["tilers", "labor_moving"], ["glaziers", "labor_moving"],
  ["exterminators", "labor_moving"],
] as const)("the requested count belongs to the worker role for %s", (role, category) => {
  const request = `need two ${role} in Brooklyn, $50/hr`;
  expect(isGigCommand(request)).toBe(true);
  expect(parseGigPosting(request)).toMatchObject({ slots: 2, category });
  expect(parseGigPosting(`not two ${role}, need three tutors`)).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting(`need a tutor to help three ${role}`).slots).toBeUndefined();
});

test("audiences, rates and services are distinct from worker counts", () => {
  expect(parseGigPosting("need a tutor for three florists, two slots")).toMatchObject({ slots: 2, category: "tutoring" });
  expect(parseGigPosting("need a tutor for three florists, two helpers")).toMatchObject({ slots: 2, category: "tutoring" });
  expect(parseGigPosting("need a tutor for three florists, 2 helpers")).toMatchObject({ slots: 2, category: "tutoring" });
  expect(parseGigPosting("need a tutor for three florists, two people")).toMatchObject({ slots: 2, category: "tutoring" });
  expect(parseGigPosting("need a tutor for three florists, 2-3 helpers").slots).toBe(0);
  expect(parseGigPosting("need a tutor for three florists").slots).toBeUndefined();
  expect(parseGigPosting("need a tutor for three florists, 2-3 slots").slots).toBe(0);
  expect(parseGigPosting("post a gig: $50 software engineer in Brooklyn").slots).toBeUndefined();
  expect(isGigCommand("need 2 mason jars")).toBe(false);
  expect(isGigCommand("need 2 drywall panels")).toBe(false);
  expect(isGigCommand("Do you need two florists?")).toBe(false);
});

test.each([
  ["audio_video", [
    "a cameraman", "a camerawoman", "a videographer",
  ]],
  ["creative", [
    "a barber", "a florist for a wedding", "a hairdresser", "a magician", "a mural", "a musician", "a seamstress",
    "a stylist", "a tailor", "an illustrator", "floral arrangements",
  ]],
  ["dev_design", [
    "a coder", "a designer", "a developer", "a programmer", "a software engineer",
  ]],
  ["event_staff", [
    "a barback", "a bartender", "a bouncer", "a chauffeur", "a doorman", "a doorwoman", "a hostess",
    "a security guard", "a server", "a sommelier", "a valet", "an usher", "coat check", "coat check staff",
  ]],
  ["labor_moving", [
    "a bricklayer", "a carpenter", "a cleaner", "a gardener", "a glazier", "a groundskeeper", "a handyman",
    "a housekeeper", "a janitor", "a landscaper", "a locksmith", "a maid", "a mason", "a mechanic", "a mover",
    "a plumber", "a roofer", "a tiler", "a welder", "an arborist", "an electrician", "an exterminator",
    "an hvac tech", "cleaning help", "drywall", "groundskeepers", "hvac", "landscaping", "pest control",
    "snow removal",
  ]],
  ["photography", [
    "a photographer",
  ]],
  ["tutoring", [
    "2 instructors for a workshop", "a coach", "a personal trainer", "a trainer", "a tutor", "a yoga instructor",
  ]],
  ["writing_ops", [
    "a bookkeeper", "a copywriter", "a proofreader for my manuscript", "a transcriber", "a translator", "a writer",
    "an editor", "an interpreter", "bookkeepers", "bookkeeping help", "proofreading for a report",
    "someone to proofread this", "transcription help",
  ]],
  [undefined, [
    "a bookseller", "a camera", "a decoder", "a door", "a floristx", "a guard", "a host", "a hostessx",
    "a landscape", "a pest", "a sommelierx", "a valetx", "an engineer", "an instructorx", "code", "glazing",
    "mason jars", "mechanical help", "parking", "plumbing supplies", "roofing supplies", "security", "snow",
    "software", "ushering help", "welding supplies", "wine",
  ]],
] as const)("the posting category for role names and tasks is %s", (category, requests) => {
  for (const request of requests) {
    expect(parseGigPosting(`post a gig: need ${request} in Brooklyn, $50/hr`).category, request).toBe(category);
  }
});

test("a guest count does not set the number of workers", () => {
  for (const request of [
    "need a bartender for 20 people", "need a bartender for a party of twenty people",
    "need a caterer serving 50 people", "need a bartender, our staff of 8 people needs help",
    "need a tutor to teach 10 people",
  ]) {
    expect(parseGigPosting(request).slots, request).toBeUndefined();
  }
  expect(parseGigPosting("need 20 people to move furniture in Brooklyn, $30/hr").slots).toBe(20);
  expect(parseGigPosting("looking for 3 people to help move in Brooklyn, $30/hr").slots).toBe(3);
  expect(parseGigPosting("need 2 movers in Brooklyn for 20 people, $30/hr").slots).toBe(2);
  expect(parseGigPosting("need a bartender, join our team of 5 people, 2 slots").slots).toBe(2);
  expect(parseGigPosting("need a tutor, training 20 people, 2 slots").slots).toBe(2);
});

test("a range needs clarification before it can supply a worker count", () => {
  for (const request of ["2-3 movers", "2–3 movers", "two to three movers", "between 2 and 3 movers", "movers, 2-3 slots"]) {
    expect(parseGigPosting(`post a gig: need ${request} in Brooklyn, $50/hr`).slots, request).toBe(0);
  }
  expect(parseGigPosting("post a gig: need three movers in Brooklyn, $50/hr").slots).toBe(3);
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").slots).toBeUndefined();
});
