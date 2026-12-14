import { describe, expect, test } from "vitest";
import { friendshipStaffVerified } from "../src/packs/friendship/info.ts";

const PASS = ["verify:age:pass", "verify:liveness:pass"];

describe("friendship staff verification with duplicate verify tags", () => {
  test("a later failed age check is not hidden by an earlier pass", () => {
    expect(friendshipStaffVerified([...PASS, "verify:age:fail"])).toBe(false);
  });
  test("a later failed liveness check is not hidden by an earlier pass", () => {
    expect(friendshipStaffVerified([...PASS, "verify:liveness:fail"])).toBe(false);
  });
  test("order does not matter: fail before pass also blocks", () => {
    expect(friendshipStaffVerified(["verify:age:fail", ...PASS])).toBe(false);
  });
  test("a pending re-check after a pass blocks", () => {
    expect(friendshipStaffVerified([...PASS, "verify:age:pending"])).toBe(false);
  });
  test("duplicate passes still verify", () => {
    expect(friendshipStaffVerified([...PASS, ...PASS])).toBe(true);
  });
  test("a single pass pair verifies and a missing check does not", () => {
    expect(friendshipStaffVerified(PASS)).toBe(true);
    expect(friendshipStaffVerified(["verify:age:pass"])).toBe(false);
    expect(friendshipStaffVerified([])).toBe(false);
  });
});
