import { describe, expect, test } from "vitest";
import { keywordApp } from "../src/apps.ts";

describe("plat-keyword-https-link", () => {
  test("plat-keyword-https-link", () => {
    expect(keywordApp("https://slop.date")).toBe("slop");
    expect(keywordApp("slop.date")).toBe("slop");
  });
});
