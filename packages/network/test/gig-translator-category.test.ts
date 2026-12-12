import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// A translator, interpreter or transcriber gig is writing/ops work like
// the copywriter and editor gigs the category hints already read; with
// no hint the draft carries no category and the poster is asked for a
// category they already stated.
test("a translator, interpreter or transcriber gig reads as writing_ops", () => {
  expect(parseGigPosting("post a gig: need a translator in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need an interpreter in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need transcription help in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a transcriber in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("existing gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need a copywriter in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
