import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("invite possessive relationship", () => {
  test("a partner's relative reads with that relationship", () => {
    expect(directInviteVouch("Invite my partner's sister Sarah")).toEqual({ firstName: "Sarah", relationship: "family" });
    expect(directInviteVouch("Invite my wife\u2019s brother Tom")).toEqual({ firstName: "Tom", relationship: "family" });
    expect(directInviteVouch("Invite my sister Sarah")).toEqual({ firstName: "Sarah", relationship: "family" });
    expect(directInviteVouch("Invite my partner Sarah")).toEqual({ firstName: "Sarah", relationship: "family" });
  });
});
