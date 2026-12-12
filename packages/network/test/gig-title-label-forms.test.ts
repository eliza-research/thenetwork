import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gig stated after gig for or a gig label keeps its title", () => {
  expect(parseGigPosting("post a gig for a photographer in Brooklyn, $50/hr").title).toBe("photographer");
  expect(parseGigPosting("create a gig for a photographer in Brooklyn, $50/hr").title).toBe("photographer");
  expect(parseGigPosting("gig: photographer in Brooklyn, $50/hr").title).toBe("photographer");
  expect(parseGigPosting("new gig: photographer in Brooklyn, $50/hr").title).toBe("photographer");
  expect(parseGigPosting("post a gig for moving help in Brooklyn, $50/hr").title).toBe("moving help");
});

test("existing gig title forms are unchanged", () => {
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").title).toBe("photographer");
  expect(parseGigPosting("need a photographer in Brooklyn, $50/hr").title).toBe("photographer");
  expect(parseGigPosting("looking for a photographer in Brooklyn, $50/hr").title).toBe("photographer");
  expect(parseGigPosting("hiring a freelance photographer in Brooklyn, $50/hr").title).toBe("photographer");
});

test("a titleless gig lead does not capture a time, place, or mode as the title", () => {
  expect(parseGigPosting("post a gig tomorrow").title).toBeUndefined();
  expect(parseGigPosting("post a gig in Brooklyn, $50/hr").title).toBeUndefined();
  expect(parseGigPosting("post a gig remote, $50/hr").title).toBeUndefined();
});

test("a mode adjective before the role is not part of the title", () => {
  expect(parseGigPosting("post a gig for a remote photographer, $50/hr").title).toBe("photographer");
  expect(parseGigPosting("need a remote photographer, $50/hr").title).toBe("photographer");
  expect(parseGigPosting("need a hybrid photographer in Brooklyn, $50/hr").title).toBe("photographer");
  expect(parseGigPosting("post a gig for an on-site photographer, $50/hr").title).toBe("photographer");
});
