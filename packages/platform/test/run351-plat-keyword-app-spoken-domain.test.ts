import { describe, expect, test } from "vitest";
import { keywordApp } from "../src/apps.ts";

describe("plat-keyword-app-spoken-domain", () => {
  test("plat-keyword-app-spoken-domain", () => {
    expect(keywordApp("slop date")).toBe("slop");
    expect(keywordApp("join friends help")).toBe("friends");
    expect(keywordApp("slop.date")).toBe("slop");
    expect(keywordApp("hello there")).toBeUndefined();
  });
});
