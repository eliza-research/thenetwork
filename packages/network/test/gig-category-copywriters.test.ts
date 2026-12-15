import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a plural copywriters gig reads as writing_ops with the copywriting skill", () => {
  const plural = parseGigPosting("post a gig: need copywriters, $50/hr");
  expect(plural.category).toBe("writing_ops");
  expect(plural.skills).toContain("copywriting");
  const titled = parseGigPosting("post a gig: copywriters needed in Brooklyn, $50/hr");
  expect(titled.category).toBe("writing_ops");
  expect(titled.skills).toContain("copywriting");
});

test("singular copywriter and copywriting gigs are unchanged", () => {
  expect(parseGigPosting("post a gig: need a copywriter, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a copywriter, $50/hr").skills).toContain("copywriting");
  expect(parseGigPosting("post a gig: need copywriting help, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need writers, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need copywritersx, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need copywritersx, $50/hr").skills).toBeUndefined();
});
