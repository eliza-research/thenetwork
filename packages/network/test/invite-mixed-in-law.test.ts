import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("directInviteVouch mixed-hyphen in-law forms", () => {
  test("reads a mixed-hyphen in-law relationship as a family vouch", () => {
    expect(directInviteVouch("Invite my mother in-law Sarah")).toEqual({ firstName: "Sarah", relationship: "family" });
    expect(directInviteVouch("Invite my sister-in law Sarah")).toEqual({ firstName: "Sarah", relationship: "family" });
    expect(directInviteVouch("Invite my father in-law Sarah")).toEqual({ firstName: "Sarah", relationship: "family" });
  });

  test("the spaced and fully hyphenated forms still read the same way", () => {
    expect(directInviteVouch("Invite my mother in law Sarah")).toEqual({ firstName: "Sarah", relationship: "family" });
    expect(directInviteVouch("Invite my mother-in-law Sarah")).toEqual({ firstName: "Sarah", relationship: "family" });
  });

  test("a mixed-hyphen in-law mention with no request or no name is not a vouch", () => {
    expect(directInviteVouch("My mother in-law Sarah is great")).toBeUndefined();
    expect(directInviteVouch("Invite my mother in-law")).toBeUndefined();
  });
});
