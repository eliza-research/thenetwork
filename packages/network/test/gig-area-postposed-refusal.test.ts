import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gig area refused after its name is not the gig area", () => {
  expect(parseGigPosting("posting a gig for a designer, $50/hr, remote, Brooklyn is not an option, Queens").area).toBe("queens");
  expect(parseGigPosting("need a mover, Brooklyn won't work, Queens, $50/hr").area).toBe("queens");
  expect(parseGigPosting("need a mover, Brooklyn is not possible, Queens, $50/hr").area).toBe("queens");
  expect(parseGigPosting("need a mover, Brooklyn, is not an option, Queens, $50/hr").area).toBe("queens");
  expect(parseGigPosting("need a mover, Brooklyn is not currently an option, Queens, $50/hr").area).toBe("queens");
  expect(parseGigPosting("need a mover, Brooklyn is not an option, $50/hr").area).toBeUndefined();
});

test("a plainly stated gig area still reads as stated", () => {
  expect(parseGigPosting("need a mover, Brooklyn is an option, $50/hr").area).toBe("brooklyn");
  expect(parseGigPosting("need a mover, Brooklyn is not only an option, Queens, $50/hr").area).toBe("brooklyn");
  expect(parseGigPosting("need a mover, Brooklyn is not merely an option, Queens, $50/hr").area).toBe("brooklyn");
  expect(parseGigPosting("need a mover, not Brooklyn, Queens, $50/hr").area).toBe("queens");
});
