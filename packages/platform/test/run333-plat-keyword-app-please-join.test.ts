import { describe, expect, test } from "vitest";
import { keywordApp } from "../src/apps.ts";

describe("plat-keyword-app-please-join", () => {
  test("plat-keyword-app-please-join", () => {
    expect(keywordApp("please join slop.date")).toBe("slop"); expect(keywordApp("join please slop.date")).toBe("slop");
    expect(keywordApp("please join slop tomorrow")).toBeUndefined(); expect(keywordApp("slop.date")).toBe("slop");
  });
});
