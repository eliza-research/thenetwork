import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// A programmer is the sibling of the already-read developer role, and a
// cameraman/camerawoman is the sibling of the already-read videographer
// role; with no category hint the draft carried no category and the
// poster was asked for a category they already stated.
test("a programmer gig reads as dev_design", () => {
  expect(parseGigPosting("post a gig: need a programmer in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need 2 programmers in Brooklyn, $50/hr").category).toBe("dev_design");
});

test("a cameraman or camerawoman gig reads as audio_video", () => {
  expect(parseGigPosting("post a gig: need a cameraman in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need 2 cameramen in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need a camerawoman in Brooklyn, $50/hr").category).toBe("audio_video");
});

test("existing gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a developer in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need a videographer in Brooklyn, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need a camera in Brooklyn, $50/hr").category).toBeUndefined();
});
