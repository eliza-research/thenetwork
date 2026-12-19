import { describe, expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

describe("Node.js as a gig skill", () => {
  test("reads Node.js like the Python skill", () => {
    const draft = parseGigPosting(
      "post a gig: need a developer with Node.js in Brooklyn, $80/hr",
    );
    expect(draft.category).toBe("dev_design");
    expect(draft.skills).toEqual(["node"]);
    expect(
      parseGigPosting("post a gig: need a developer with nodejs in Brooklyn, $80/hr").skills,
    ).toEqual(["node"]);
    expect(
      parseGigPosting("post a gig: need a developer with python in Brooklyn, $80/hr").skills,
    ).toEqual(["python"]);
  });

  test("keeps a declined Node.js requirement unread", () => {
    expect(
      parseGigPosting("post a gig: need a developer, no Node.js, in Brooklyn, $80/hr").skills,
    ).toBeUndefined();
    expect(
      parseGigPosting(
        "post a gig: need a developer, Node.js experience not required, in Brooklyn, $80/hr",
      ).skills,
    ).toBeUndefined();
  });
});
