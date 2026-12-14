import { describe, expect, test } from "vitest";
import { keywordApp } from "../src/apps.ts";

describe("platform-keyword-app-trailing-dots", () => {
  test("platform-keyword-app-trailing-dots", () => {
    expect(keywordApp("slop.date..")).toBe("slop");
    expect(keywordApp("join slop")).toBe("slop");
    expect(keywordApp("slop is great")).toBeUndefined();
  });
});
