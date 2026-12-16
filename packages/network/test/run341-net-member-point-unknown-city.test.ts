import { describe, expect, test } from "vitest";
import { memberPoint } from "../src/geo.ts";

describe("net-member-point-unknown-city", () => {
  test("net-member-point-unknown-city", () => {
    const p = memberPoint("ada", undefined, "atlantis" as never);
    expect(Number.isFinite(p.lat)).toBe(true); expect(Number.isFinite(p.lng)).toBe(true);
    expect(memberPoint("ada", undefined, "sf")).toEqual(memberPoint("ada", undefined, "sf"));
    expect(memberPoint("ada", undefined, "atlantis" as never)).toEqual(memberPoint("ada", undefined));
  });
});
