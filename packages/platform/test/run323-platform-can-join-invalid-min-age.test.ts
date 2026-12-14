import { describe, expect, test } from "vitest";
import { canJoinApp } from "../src/age.ts";

describe("platform-can-join-invalid-min-age", () => {
  test("platform-can-join-invalid-min-age", () => {
    expect(canJoinApp(20, { minJoinAge: -5 })).toBe(false);
    expect(canJoinApp(20, { minJoinAge: 18 })).toBe(true);
    expect(canJoinApp(17, { minJoinAge: 18 })).toBe(false);
  });
});
