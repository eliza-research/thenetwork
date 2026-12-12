import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("directInviteVouch lowercase casing", () => {
  test("a lowercase first name reads like its capitalised form", () => {
    expect(directInviteVouch("invite my friend sarah")).toEqual({ firstName: "Sarah", relationship: "friend" });
    expect(directInviteVouch("Invite My Friend Sarah")).toEqual({ firstName: "Sarah", relationship: "friend" });
    expect(directInviteVouch("invite my friend Sarah")).toEqual({ firstName: "Sarah", relationship: "friend" });
    expect(directInviteVouch("please invite my coworker alex, please")).toEqual({ firstName: "Alex", relationship: "coworker" });
  });

  test("a nameless request still reads as no vouch", () => {
    expect(directInviteVouch("invite my friend tomorrow")).toBeUndefined();
    expect(directInviteVouch("invite my friend please")).toBeUndefined();
    expect(directInviteVouch("invite my friend to join")).toBeUndefined();
  });
});
