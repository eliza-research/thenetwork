import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gig skill stated as Kotlin is read", () => {
  expect(parseGigPosting("need a developer with Kotlin, $75/hr").skills).toEqual(["kotlin"]);
  expect(parseGigPosting("need a developer with React, $75/hr").skills).toEqual(["react"]);
});

test("a refused Kotlin skill stays unread", () => {
  expect(parseGigPosting("need a developer, no Kotlin, $75/hr").skills).toBeUndefined();
  expect(parseGigPosting("need a developer, Kotlin not needed, $75/hr").skills).toBeUndefined();
});
