import { describe, expect, it } from "vitest";
import { friendshipStaffVerified } from "../src/packs/friendship/info.ts";

const agePass = "verify:age:pass";
const livePass = "verify:liveness:pass";

describe("friendshipStaffVerified", () => {
  it("is false when a conflicting verify tag follows or precedes a pass", () => {
    expect(friendshipStaffVerified([agePass, livePass, "verify:age:fail"])).toBe(false);
    expect(friendshipStaffVerified(["verify:age:fail", agePass, livePass])).toBe(false);
    expect(friendshipStaffVerified([agePass, livePass, "verify:liveness:pending"])).toBe(false);
  });
  it("is true for clean passes and false when one side is missing", () => {
    expect(friendshipStaffVerified([agePass, livePass])).toBe(true);
    expect(friendshipStaffVerified([agePass, agePass, livePass])).toBe(true);
    expect(friendshipStaffVerified([agePass])).toBe(false);
    expect(friendshipStaffVerified([])).toBe(false);
  });
});
