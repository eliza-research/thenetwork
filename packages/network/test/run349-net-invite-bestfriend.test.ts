import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-bestfriend", () => {
  test("net-invite-bestfriend", () => {
    expect(directInviteVouch("invite my bestfriend Sarah")).toEqual({ firstName: "Sarah", relationship: "friend" });
    expect(directInviteVouch("invite my best friend Sarah")).toEqual({ firstName: "Sarah", relationship: "friend" });
  });
});
