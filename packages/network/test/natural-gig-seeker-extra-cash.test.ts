import { expect, test } from "vitest";
import { parseNaturalGigIntent } from "../src/gigs.ts";

test("needing extra cash for the weekend reads as gig seeking", () => {
  expect(parseNaturalGigIntent("I need extra cash this weekend")?.side).toBe("seeking");
  expect(parseNaturalGigIntent("need some extra money this weekend")?.side).toBe("seeking");
  expect(parseNaturalGigIntent("I want extra cash from gigs")?.side).toBe("seeking");
  expect(parseNaturalGigIntent("need cash this weekend")?.side).toBe("seeking");
});

test("existing natural gig intent readings are unchanged", () => {
  expect(parseNaturalGigIntent("looking to make extra cash this weekend")?.side).toBe("seeking");
  expect(parseNaturalGigIntent("I'm a photographer selling portraits")?.side).toBe("offering");
  expect(parseNaturalGigIntent("I need money")).toBeUndefined();
  expect(parseNaturalGigIntent("need extra cash for rent")).toBeUndefined();
});
