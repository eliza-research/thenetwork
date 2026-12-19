import { describe, expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

describe("gig skill stated as WordPress", () => {
  test("a WordPress gig skill is read", () => {
    expect(parseGigPosting("need a developer with WordPress, $75/hr").skills).toEqual(["wordpress"]);
  });
  test("a refused WordPress skill stays unread", () => {
    expect(parseGigPosting("need a developer, no WordPress, $75/hr").skills ?? []).toEqual([]);
  });
});
