import { describe, expect, test } from "vitest";
import { keywordApp } from "../src/apps.ts";

describe("plat-keyword-app-space-domain", () => {
  test("plat-keyword-app-space-domain", () => {
    expect(keywordApp("slop date")).toBe("slop");
    expect(keywordApp("join slop date")).toBe("slop");
    expect(keywordApp("slop")).toBe("slop");
    expect(keywordApp("I like slop date a lot")).toBeUndefined();
  });
});
