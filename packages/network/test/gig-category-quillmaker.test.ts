import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a quillmaker gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a quillmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need quillmakers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a quill-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need quill-makers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a quill maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need quill makers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 quillmakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two quill-makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a quillmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: hiring quillmakers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: hiring 2 quillmakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: looking for quillmakers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need quillmaking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need quill-making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need quill making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a quillmaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three quillmakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no quillmakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no quillmaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no quill-making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not quillmaking")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: quillmakers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: quillmakers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: quillmakers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: quillmakers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: quillmakers not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: quillmakers no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: quillmakers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, quillmakers not needed")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, quillmakers no longer required")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: a quillmaker is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a quill-maker isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: quillmaking is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: quill-making isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: quill making is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a quillmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need quillmakingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a quill in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a quillmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need quillmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for quill-makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a quillmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring quillmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 quillmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two quillmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two quillmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a quillmaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
