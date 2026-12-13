import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("invite former roommate", () => {
  test("invite former roommate", () => {
    expect(directInviteVouch("Invite my former roommate Maya")).toEqual({ firstName: "Maya", relationship: "roommate" });
    expect(directInviteVouch("Invite my ex-roommate Maya")).toEqual({ firstName: "Maya", relationship: "roommate" });
    expect(directInviteVouch("Invite my roommate Maya")).toEqual({ firstName: "Maya", relationship: "roommate" });
  });
});
