import { describe, expect, test } from "vitest";
import { friendshipStaffVerified } from "../src/packs/friendship/info.ts";

describe("engine-staff-verified-conflicting-tags", () => {
  test("engine-staff-verified-conflicting-tags", () => {
    expect(friendshipStaffVerified(["verify:age:pass", "verify:age:fail", "verify:liveness:pass"])).toBe(false); expect(friendshipStaffVerified(["verify:age:pass", "verify:liveness:pass", "verify:liveness:fail"])).toBe(false);
    expect(friendshipStaffVerified(["verify:age:pass", "verify:liveness:pass"])).toBe(true); expect(friendshipStaffVerified(["verify:age:fail", "verify:liveness:pass"])).toBe(false);
  });
});
