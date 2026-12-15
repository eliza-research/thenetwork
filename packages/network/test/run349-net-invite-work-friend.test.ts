import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-work-friend", () => {
  test("net-invite-work-friend", () => {
    expect(directInviteVouch("invite my work friend Sarah")).toEqual({ firstName: "Sarah", relationship: "coworker" });
    expect(directInviteVouch("invite my coworker Sarah")).toEqual({ firstName: "Sarah", relationship: "coworker" });
  });
});
