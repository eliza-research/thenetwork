import { describe, expect, test } from "vitest";
import { keywordApp } from "../src/apps.ts";

describe("plat-keyword-app-joining", () => {
  test("plat-keyword-app-joining", () => {
    expect(keywordApp("joining slop")).toBe("slop");
    expect(keywordApp("join slop please")).toBe("slop");
    expect(keywordApp("slop")).toBe("slop");
    expect(keywordApp("I like slop a lot")).toBeUndefined();
  });
});
