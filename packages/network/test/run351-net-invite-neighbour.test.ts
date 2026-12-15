import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-neighbour", () => {
  test("net-invite-neighbour", () => {
    expect(directInviteVouch("please invite my neighbour Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("please invite my neighbor Ben")).toEqual({ firstName: "Ben", relationship: "friend" });
  });
});
