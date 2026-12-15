import { describe, expect, test } from "vitest";
import { keywordApp } from "../src/apps.ts";

describe("plat-keyword-sign-up-for", () => {
  test("plat-keyword-sign-up-for", () => {
    expect(keywordApp("sign up for slop")).toBe("slop");
    expect(keywordApp("join slop")).toBe("slop");
  });
});
