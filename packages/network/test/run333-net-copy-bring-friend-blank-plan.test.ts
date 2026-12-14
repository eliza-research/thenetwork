import { describe, expect, test } from "vitest";
import { buildBringAFriendInviteCopy } from "../src/copy.ts";

describe("net-copy-bring-friend-blank-plan", () => {
  test("net-copy-bring-friend-blank-plan", () => {
    const text = buildBringAFriendInviteCopy({ planLabel: "  ", friendName: " " }); expect(text).not.toContain("for ?"); expect(text).toContain("Want to bring a +1?");
    expect(buildBringAFriendInviteCopy({ planLabel: "Saturday brunch" })).toContain("for Saturday brunch");
  });
});
