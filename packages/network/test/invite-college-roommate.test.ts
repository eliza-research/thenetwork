import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("direct invite vouch modifiers", () => {
  test("college/former/childhood-best modifiers keep the relationship", () => {
    expect(directInviteVouch("Invite my college roommate Maya")).toEqual({ firstName: "Maya", relationship: "roommate" });
    expect(directInviteVouch("Invite my former coworker Maya")).toEqual({ firstName: "Maya", relationship: "coworker" });
    expect(directInviteVouch("Invite my childhood best friend Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Invite my roommate Maya")).toEqual({ firstName: "Maya", relationship: "roommate" });
  });
});
