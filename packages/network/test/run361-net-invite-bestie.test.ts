import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-bestie", () => {
  test("net-invite-bestie", () => {
    expect(directInviteVouch("please invite my bestie Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
  });
});
