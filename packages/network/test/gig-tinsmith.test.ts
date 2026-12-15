import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("counted tinsmith gigs read slots like other trades", () => {
  expect(isGigCommand("need 2 tinsmiths in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tinsmiths in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two tinsmiths in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two tinsmiths?")).toBe(false);
});

test("a tinsmith offering services is a natural gig offerer", () => {
  expect(parseNaturalGigIntent("I'm a tinsmith offering sheet-metal repair")?.side).toBe("offering");
  expect(parseNaturalGigIntent("I'm a plumber offering repairs")?.side).toBe("offering");
});
