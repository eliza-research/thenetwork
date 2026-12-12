import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("directInviteVouch superlative and stacked friend forms", () => {
  test("reads an oldest, closest, or dearest friend as a friend vouch", () => {
    expect(directInviteVouch("Invite my oldest friend Sarah")).toEqual({ firstName: "Sarah", relationship: "friend" });
    expect(directInviteVouch("Invite my closest friend Sarah")).toEqual({ firstName: "Sarah", relationship: "friend" });
    expect(directInviteVouch("Invite my dearest friend Sarah")).toEqual({ firstName: "Sarah", relationship: "friend" });
  });

  test("reads a childhood or longtime best friend as a friend vouch", () => {
    expect(directInviteVouch("Invite my childhood best friend Sarah")).toEqual({ firstName: "Sarah", relationship: "friend" });
    expect(directInviteVouch("Invite my longtime best friend Sarah")).toEqual({ firstName: "Sarah", relationship: "friend" });
    expect(directInviteVouch("Invite my old friend Sarah")).toEqual({ firstName: "Sarah", relationship: "friend" });
  });

  test("a superlative with no friend noun or no request is not a vouch", () => {
    expect(directInviteVouch("Invite my oldest Sarah")).toBeUndefined();
    expect(directInviteVouch("My oldest friend Sarah is great")).toBeUndefined();
  });
});
