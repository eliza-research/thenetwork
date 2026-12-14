import { describe, expect, test } from "vitest";
import { canJoinApp } from "../src/age.ts";

describe("plat-age-join-min-floor", () => {
  test("plat-age-join-min-floor", () => {
    expect(canJoinApp(5, { minJoinAge: 0 })).toBe(false); expect(canJoinApp(12, { minJoinAge: 0 })).toBe(false);
    expect(canJoinApp(18, { minJoinAge: 18 })).toBe(true); expect(canJoinApp(17, { minJoinAge: 18 })).toBe(false);
  });
});
