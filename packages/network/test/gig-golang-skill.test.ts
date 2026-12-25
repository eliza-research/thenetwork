import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gig skill stated as Golang is read", () => {
  expect(parseGigPosting("need a developer with Golang, $75/hr").skills).toEqual(["golang"]);
  expect(parseGigPosting("need a developer with React, $75/hr").skills).toEqual(["react"]);
});

test("a refused Golang skill and the verb go stay unread", () => {
  expect(parseGigPosting("need a developer, no Golang, $75/hr").skills ?? []).toEqual([]);
  expect(parseGigPosting("need a developer to go, $75/hr").skills ?? []).toEqual([]);
});
