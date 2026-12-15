import { describe, expect, test } from "vitest";
import { keywordApp } from "../src/apps.ts";

describe("plat-keyword-app-spaced-domain", () => {
  test("plat-keyword-app-spaced-domain", () => {
    expect(keywordApp("slop date")).toBe("slop");
    expect(keywordApp("join friends help")).toBe("friends");
    expect(keywordApp("slop.date")).toBe("slop");
    expect(keywordApp("i like slop date")).toBeUndefined();
  });
});
