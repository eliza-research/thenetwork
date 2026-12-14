import { describe, expect, it } from "bun:test";
import { inferInviteDepthFromRelationship } from "../src/invitation";

describe("inferInviteDepthFromRelationship - mates", () => {
  it("reads \"mates\" as knowing them well", () => {
    // "mates" was not a depth cue, so this used to fall through to
    // "acquaintance", and a negated "not mates" read the same.
    expect(inferInviteDepthFromRelationship("we are mates")).toBe("well");
    expect(inferInviteDepthFromRelationship("we are not mates")).toBe(
      "somewhat",
    );
    expect(inferInviteDepthFromRelationship("a work colleague")).toBe(
      "acquaintance",
    );
  });
});
