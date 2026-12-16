import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a coordinated refused gig area list saves none of its areas as the gig area", () => {
  expect(parseGigPosting("need a mover, $50/hr, Brooklyn or Queens is not an option, Manhattan").area).toBe("manhattan");
  expect(parseGigPosting("need a mover, $50/hr, Queens or Brooklyn is not possible, Manhattan").area).toBe("manhattan");
  expect(parseGigPosting("need a mover, $50/hr, Brooklyn and Queens won't work, Manhattan").area).toBe("manhattan");
});

test("stated gig areas are unchanged", () => {
  expect(parseGigPosting("need a mover, $50/hr, not in Brooklyn or Queens, in Manhattan").area).toBe("manhattan");
  expect(parseGigPosting("need a mover, $50/hr, in Brooklyn or Queens").area).toBe("brooklyn");
  expect(parseGigPosting("need a mover, $50/hr, Brooklyn is an option, Queens").area).toBe("brooklyn");
});
