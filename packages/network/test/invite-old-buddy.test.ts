import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("direct invite vouch buddy/pal modifiers", () => {
  test("old/close buddy and good/dear pal keep the friend relationship", () => {
    expect(directInviteVouch("Invite my old buddy Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Invite my close buddy Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Invite my good pal Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Invite my buddy Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
  });
});
