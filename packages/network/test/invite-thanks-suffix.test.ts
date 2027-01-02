import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("direct invite vouch with a thanks suffix", () => {
  test("a trailing thanks reads like a trailing please", () => {
    expect(directInviteVouch("Invite my friend Maya thanks")?.firstName).toBe("Maya");
    expect(directInviteVouch("Invite my friend Maya, thanks")?.firstName).toBe("Maya");
    expect(directInviteVouch("Invite my cousin Ana please thanks")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my friend Maya thank you")?.firstName).toBe("Maya");
    expect(directInviteVouch("Invite my friend Maya please")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Don't invite my friend Maya thanks")).toBeUndefined();
  });
});
