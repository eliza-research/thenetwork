import { describe, expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";
import { parsePosting } from "../src/jobs.ts";

describe("posting titles with accented letters", () => {
  test("a job title with an accent is read like its unaccented spelling", () => {
    expect(parsePosting("hiring a café manager in Brooklyn, $90k-$110k, remote").title).toBe("café manager");
    expect(parsePosting("hiring a piñata maker, $50k-$60k").title).toBe("piñata maker");
    expect(parsePosting("hiring a cafe manager in Brooklyn, $90k-$110k, remote").title).toBe("cafe manager");
  });

  test("a gig title with an accent is read like its unaccented spelling", () => {
    expect(parseGigPosting("need a café helper in Brooklyn, $25/hr").title).toBe("café helper");
    expect(parseGigPosting("need a crêpe chef today, $30/hr").title).toBe("crêpe chef");
    expect(parseGigPosting("need a cafe helper in Brooklyn, $25/hr").title).toBe("cafe helper");
  });

  test("a decomposed accent reads as the composed title", () => {
    expect(parsePosting("hiring a cafe\u0301 manager in Brooklyn, $90k-$110k").title).toBe("café manager");
    expect(parseGigPosting("need a cafe\u0301 helper in Brooklyn, $25/hr").title).toBe("café helper");
  });
});
