import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("directInviteVouch spaced in-law forms", () => {
  test("reads a spaced in-law relationship as a family vouch", () => {
    expect(directInviteVouch("Invite my mother in law Sarah")).toEqual({ firstName: "Sarah", relationship: "family" });
    expect(directInviteVouch("Invite my sister in law Sarah")).toEqual({ firstName: "Sarah", relationship: "family" });
    expect(directInviteVouch("Invite my son in law Sarah")).toEqual({ firstName: "Sarah", relationship: "family" });
  });

  test("the hyphenated form still reads the same way", () => {
    expect(directInviteVouch("Invite my mother-in-law Sarah")).toEqual({ firstName: "Sarah", relationship: "family" });
  });

  test("a spaced in-law mention with no request or no name is not a vouch", () => {
    expect(directInviteVouch("My mother in law Sarah is great")).toBeUndefined();
    expect(directInviteVouch("Invite my mother in law")).toBeUndefined();
  });
});
