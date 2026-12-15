import { describe, expect, test } from "vitest";
import { friendshipStaffVerified } from "../src/packs/friendship/info.ts";

describe("eng-staff-verified-later-pass", () => {
  test("eng-staff-verified-later-pass", () => {
    expect(friendshipStaffVerified(["verify:age:pending", "verify:age:pass", "verify:liveness:pass"])).toBe(true);
    expect(friendshipStaffVerified(["verify:age:pass"])).toBe(false);
    expect(friendshipStaffVerified(["verify:age:pass", "verify:liveness:fail"])).toBe(false);
  });
});
