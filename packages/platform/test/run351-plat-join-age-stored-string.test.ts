import { describe, expect, test } from "vitest";
import { joinAgeCheck } from "../src/age.ts";

describe("plat-join-age-stored-string", () => {
  test("plat-join-age-stored-string", () => {
    expect(joinAgeCheck(25, "17" as never, { minJoinAge: 18 })).toEqual({ ok: false, effective: 17 });
    expect(joinAgeCheck(25, 30, { minJoinAge: 18 })).toEqual({ ok: true, effective: 25 });
    expect(joinAgeCheck(25, "abc" as never, { minJoinAge: 18 })).toEqual({ ok: false, effective: undefined });
    expect(joinAgeCheck(25, "" as never, { minJoinAge: 18 })).toEqual({ ok: false, effective: undefined });
    expect(joinAgeCheck(25, "  " as never, { minJoinAge: 18 })).toEqual({ ok: false, effective: undefined });
  });
});
