import { describe, expect, it } from "bun:test";
import { inferInviteDepthFromRelationship } from "../src/invitation";

describe("inferInviteDepthFromRelationship - chums", () => {
  it("reads \"chums\" as knowing them well", () => {
    // "chums" was not a depth cue, so this used to fall through to
    // "acquaintance", and a negated "not chums" read the same.
    expect(inferInviteDepthFromRelationship("we are chums")).toBe("well");
    expect(inferInviteDepthFromRelationship("we are not chums")).toBe(
      "somewhat",
    );
    expect(inferInviteDepthFromRelationship("a work colleague")).toBe(
      "acquaintance",
    );
  });
});
