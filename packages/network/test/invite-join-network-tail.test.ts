import { describe, expect, it } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("directInviteVouch join-the-network tail", () => {
  it("reads the full join tail like the short forms", () => {
    expect(directInviteVouch("invite my friend Sarah to join the network")).toEqual({ firstName: "Sarah", relationship: "friend" });
    expect(directInviteVouch("invite my friend Sarah to join us please")).toEqual({ firstName: "Sarah", relationship: "friend" });
    expect(directInviteVouch("invite my friend Sarah to join")).toEqual({ firstName: "Sarah", relationship: "friend" });
  });
  it("controls: joining something else is not a vouch", () => {
    expect(directInviteVouch("invite my friend Sarah to join the gym")).toBeUndefined();
  });
});
