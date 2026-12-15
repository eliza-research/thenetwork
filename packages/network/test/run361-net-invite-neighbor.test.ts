import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-neighbor", () => {
  test("net-invite-neighbor", () => {
    expect(directInviteVouch("please invite my neighbor Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
  });
});
