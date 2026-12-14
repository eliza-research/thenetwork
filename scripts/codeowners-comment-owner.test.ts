import { describe, expect, test } from "vitest";
import { verifyCodeownersCoverage } from "./ci-tier-guard.ts";

describe("verifyCodeownersCoverage owner tokens", () => {
  test("a trailing comment or a bare name does not cover a required path", () => {
    expect(verifyCodeownersCoverage("/spec/lock.json # @team\n", ["/spec/lock.json"]))
      .toEqual({ ok: false, missing: ["/spec/lock.json"] });
    expect(verifyCodeownersCoverage("/spec/lock.json plainname\n", ["/spec/lock.json"]).ok).toBe(false);
    expect(verifyCodeownersCoverage("/spec/lock.json\n", ["/spec/lock.json"]).ok).toBe(false);
  });

  test("a real owner before a comment still covers the path", () => {
    expect(verifyCodeownersCoverage("/spec/lock.json @team # note\n", ["/spec/lock.json"]).ok).toBe(true);
    expect(verifyCodeownersCoverage("/spec/lock.json owner@example.com\n", ["/spec/lock.json"]).ok).toBe(true);
    expect(verifyCodeownersCoverage("# /spec/lock.json @team\n", ["/spec/lock.json"]).ok).toBe(false);
  });
});
