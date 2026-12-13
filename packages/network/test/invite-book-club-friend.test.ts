import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("direct invite vouch activity friends", () => {
  test("book club/hiking/trivia modifiers keep the friend relationship", () => {
    expect(directInviteVouch("Invite my book club friend Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Invite my hiking buddy Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Invite my trivia friend Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Invite my friend Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
  });
});
