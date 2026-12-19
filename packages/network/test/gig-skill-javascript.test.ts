import { describe, expect, it } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

describe("gig skill stated as JavaScript", () => {
  it("reads JavaScript as a skill like TypeScript", () => {
    expect(parseGigPosting("post a gig: need a developer with javascript in Brooklyn, $80/hr"))
      .toMatchObject({ category: "dev_design", skills: ["javascript"] });
    expect(parseGigPosting("post a gig: need a developer with typescript in Brooklyn, $80/hr"))
      .toMatchObject({ category: "dev_design", skills: ["typescript"] });
  });

  it("keeps a declined JavaScript requirement unread", () => {
    expect(parseGigPosting("post a gig: need a developer, no javascript, in Brooklyn, $80/hr").skills)
      .toBeUndefined();
    expect(parseGigPosting("post a gig: need a developer in Brooklyn, javascript not required, $80/hr").skills)
      .toBeUndefined();
  });
});
