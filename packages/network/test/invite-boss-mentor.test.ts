import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("directInviteVouch boss and mentor", () => {
  test("boss and mentor vouches read as coworker", () => {
    expect(directInviteVouch("Invite my boss Maya")).toEqual({ firstName: "Maya", relationship: "coworker" });
    expect(directInviteVouch("Invite my mentor Maya")).toEqual({ firstName: "Maya", relationship: "coworker" });
    expect(directInviteVouch("Invite my friend Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Invite my neighbour Maya")).toBeUndefined();
  });
});
