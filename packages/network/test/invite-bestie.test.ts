import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("directInviteVouch bestie", () => {
  test("reads a named bestie invite like a named best friend invite", () => {
    expect(directInviteVouch("Invite my bestie Rosa")).toEqual({ firstName: "Rosa", relationship: "friend" });
    expect(directInviteVouch("Invite my best friend Rosa")).toEqual({ firstName: "Rosa", relationship: "friend" });
  });

  test("keeps third-person and unnamed bestie forms unread", () => {
    expect(directInviteVouch("Invite her bestie Rosa")).toBeUndefined();
    expect(directInviteVouch("Invite my bestie")).toBeUndefined();
  });
});
