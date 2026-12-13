import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("direct invite vouch activity friends", () => {
  test("gym/church/running modifiers keep the friend relationship", () => {
    expect(directInviteVouch("Invite my gym buddy Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Invite my church friend Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Invite my running buddy Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Invite my friend Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
  });
});
