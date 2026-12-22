import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a lighting technician gig reads as audio_video like a videographer gig", () => {
  expect(parseGigPosting("post a gig: need a lighting technician in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need lighting technicians in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need a lighting-technician in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need a lighting tech in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need lighting-techs in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need 2 lighting technicians in Brooklyn, $50/hr")).toMatchObject({ category: "audio_video", slots: 2 });
  expect(parseGigPosting("post a gig: need two lighting techs in Brooklyn, $50/hr")).toMatchObject({ category: "audio_video", slots: 2 });
  expect(parseGigPosting("post a gig: need stage lighting in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need stage-lighting in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need lighting design in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need lighting-design in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need a videographer in Brooklyn, $50/hr").category).toBe("audio_video");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a lighting technician")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three lighting technicians").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no lighting technicians needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no stage lighting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not lighting design")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: lighting technicians are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: lighting technicians aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: lighting techs are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: stage lighting is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: lighting-design isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: lighting design is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a lighting technicianx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need stage lightingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need lighting in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a technician in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a lighting technician in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need lighting technicians in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for lighting-techs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a lighting technician in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring lighting technicians in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 lighting technicians in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two lighting technicians in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two lighting technicians in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a lighting technician?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
