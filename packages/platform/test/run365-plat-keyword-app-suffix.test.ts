import { describe, expect, test } from "vitest";
import { keywordApp } from "../src/apps.ts";

describe("plat-keyword-app-suffix", () => {
  test("plat-keyword-app-suffix", () => {
    expect(keywordApp("slop app")).toBe("slop");
    expect(keywordApp("slop")).toBe("slop");
    expect(keywordApp("hello there")).toBeUndefined();
  });
});
