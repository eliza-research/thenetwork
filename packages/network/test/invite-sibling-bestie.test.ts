import { describe, expect, it } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("direct invite sibling and bestie", () => {
  it("reads a sibling as family and a bestie as a friend", () => {
    expect(directInviteVouch("Invite my sister Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my sibling Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my older sibling Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my bestie Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
  });

  it("keeps refusals, statements, and unlisted relationships unread", () => {
    expect(directInviteVouch("Don't invite my sibling Ana.")).toBeUndefined();
    expect(directInviteVouch("My sibling Ana would love this.")).toBeUndefined();
    expect(directInviteVouch("Invite my neighbor Ana")).toBeUndefined();
  });
});
