import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a counted proofreader gig reads its slots like a counted editor or writer gig", () => {
  expect(isGigCommand("need 2 proofreaders in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 proofreaders in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "writing_ops",
  });
  expect(isGigCommand("need two proofreaders in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need two proofreaders, $50/hr")).toMatchObject({
    slots: 2, category: "writing_ops",
  });
});

test("an uncounted editors gig reads as writing_ops like writers or proofreaders", () => {
  expect(parseGigPosting("post a gig: need editors, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need an editor, $50/hr").category).toBe("writing_ops");
});

test("proofreader counts keep their guards", () => {
  expect(isGigCommand("Do you need two proofreaders?")).toBe(false);
  expect(parseGigPosting("post a gig: need a proofreader, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: $75 proofreader in Brooklyn").slots).toBeUndefined();
});
