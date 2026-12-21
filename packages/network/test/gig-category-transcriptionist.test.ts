import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a transcriptionist gig reads as writing_ops, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a transcriptionist in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 transcriptionists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
  expect(isGigCommand("need two transcriptionists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two transcriptionists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
});

test("the requested count belongs to the worker role for transcriptionists", () => {
  expect(parseGigPosting("not two transcriptionists, need three writers")).toMatchObject({ slots: 3, category: "writing_ops" });
  expect(parseGigPosting("need a writer to help three transcriptionists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two transcriptionists?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, transcription").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
