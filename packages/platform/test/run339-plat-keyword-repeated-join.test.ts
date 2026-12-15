import { describe, expect, test } from "vitest";
import { keywordApp } from "../src/apps.ts";

describe("plat-keyword-repeated-join", () => {
  test("plat-keyword-repeated-join", () => {
    expect(keywordApp("join join slop")).toBe("slop");
    expect(keywordApp("join slop")).toBe("slop");
    expect(keywordApp("join the slop")).toBeUndefined();
    expect(keywordApp("slop")).toBe("slop");
    expect(keywordApp("join join slop...")).toBe("slop"); expect(keywordApp("join slop...")).toBe("slop");
  });
});
