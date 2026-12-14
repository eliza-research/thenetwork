import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a translator, interpreter or transcriber gig reads as writing_ops", () => {
  expect(parseGigPosting("post a gig: need a translator in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need an interpreter in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need transcription help in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a transcriber in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("plural translator, interpreter and transcriber gigs read as writing_ops", () => {
  expect(parseGigPosting("post a gig: need 2 translators in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 interpreters in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 transcribers in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("a gig stated with translate, interpret or transcribe reads as writing_ops", () => {
  expect(parseGigPosting("post a gig: need someone to translate a resume, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need someone to interpret at a meeting, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need someone to transcribe an interview, $50/hr").category).toBe("writing_ops");
});

test("existing gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need a copywriter in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a proofreader in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a react translation app built, $50/hr").category).toBe("dev_design");
});
