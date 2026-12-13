import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("invite-classmate", () => {
  test("invite-classmate", () => {
    expect(directInviteVouch("Invite my classmate Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Invite my cousin Maya")).toEqual({ firstName: "Maya", relationship: "family" });
  });
});
