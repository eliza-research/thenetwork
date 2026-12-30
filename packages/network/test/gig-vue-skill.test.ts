import { describe, expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

describe("gig skill stated as Vue", () => {
  test("a Vue gig skill is read", () => {
    expect(parseGigPosting("need a developer with Vue, $75/hr").skills).toEqual(["vue"]);
    expect(parseGigPosting("need a developer with Vue.js, $75/hr").skills).toEqual(["vue"]);
  });
  test("a refused Vue skill stays unread", () => {
    expect(parseGigPosting("need a developer, no Vue, $75/hr").skills ?? []).toEqual([]);
  });
});
