import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("invite-next-door-neighbor", () => {
  test("invite-next-door-neighbor", () => {
    expect(directInviteVouch("Invite my next-door neighbor Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Invite my neighbor Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
  });
});
