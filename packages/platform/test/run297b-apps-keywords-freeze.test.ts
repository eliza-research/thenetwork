import { describe, expect, test } from "vitest";
import { APPS, APP_KEYWORDS, keywordApp, publicAppInfo } from "../src/apps.ts";

describe("platform app definitions", () => {
  test("APPS and APP_KEYWORDS cannot be mutated through their exports", () => {
    expect(Object.isFrozen(APPS)).toBe(true);
    expect(Object.isFrozen(APPS.slop)).toBe(true);
    expect(Object.isFrozen(APPS.slop.brand)).toBe(true);
    expect(Object.isFrozen(APPS.slop.consent)).toBe(true);
    expect(Object.isFrozen(APP_KEYWORDS)).toBe(true);
    expect(Object.isFrozen(APP_KEYWORDS.slop)).toBe(true);
    expect(() => {
      (APPS.slop as { minJoinAge: number }).minJoinAge = 13;
    }).toThrow();
    expect(() => {
      (APP_KEYWORDS.slop as string[]).push("evil");
    }).toThrow();
    expect(keywordApp("slop")).toBe("slop");
    expect(publicAppInfo(APPS.slop).domain).toBe(APPS.slop.domain);
  });
});
