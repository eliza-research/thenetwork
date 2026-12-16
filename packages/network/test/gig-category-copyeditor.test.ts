import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a copyeditor gig reads as writing_ops like an editor or copywriter gig", () => {
  expect(parseGigPosting("post a gig: need a copyeditor for my manuscript, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need copyediting for a report, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need an editor, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a copyeditorx, $50/hr").category).toBeUndefined();
});

test("copyeditors count as gig slots and a refused copyeditor is ignored", () => {
  expect(parseGigPosting("post a gig: need 2 copyeditors, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two copyeditors, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a copyeditor")).toMatchObject({ category: "tutoring", slots: 2 });
});

test("asking for a copyeditor starts a gig, asking a question does not", () => {
  expect(isGigCommand("need a copyeditor in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a copyeditor, $50/hr")).toBe(true);
  expect(isGigCommand("need a copyeditor?")).toBe(false);
});
