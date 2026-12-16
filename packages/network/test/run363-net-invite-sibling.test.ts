import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-sibling", () => {
  test("net-invite-sibling", () => {
    expect(directInviteVouch("please invite my sibling Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("please invite my older sibling Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("please invite my twin sibling Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("please invite my step-sibling Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("please invite my half-sibling Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("please invite my sibling-in-law Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("please invite my sibling in law Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  });
});
