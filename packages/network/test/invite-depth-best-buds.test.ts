import { describe, expect, it } from "bun:test";
import { inferInviteDepthFromRelationship } from "../src/invitation";

describe("inferInviteDepthFromRelationship - best buds", () => {
  it("reads \"best buds\" as knowing them well", () => {
    // "best buds" was not a depth cue, so this used to fall through to
    // "acquaintance", and a negated "not best buds" read the same.
    expect(inferInviteDepthFromRelationship("we are best buds")).toBe("well");
    expect(inferInviteDepthFromRelationship("we are not best buds")).toBe(
      "somewhat",
    );
    expect(inferInviteDepthFromRelationship("a work colleague")).toBe(
      "acquaintance",
    );
  });
});
