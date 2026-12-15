import { describe, expect, test } from "vitest";
import { joinAgeCheck } from "../src/age.ts";

describe("plat-join-age-corrupt-stored", () => {
  test("plat-join-age-corrupt-stored", () => {
    expect(joinAgeCheck(30, Number.NaN, { minJoinAge: 18 })).toEqual({ ok: false, effective: undefined });
    expect(joinAgeCheck(30, -5, { minJoinAge: 18 }).ok).toBe(false);
    expect(joinAgeCheck(30, 25, { minJoinAge: 18 })).toEqual({ ok: true, effective: 25 });
    expect(joinAgeCheck(30, null, { minJoinAge: 18 })).toEqual({ ok: true, effective: 30 });
  });
});
