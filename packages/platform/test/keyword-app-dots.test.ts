import { describe, expect, test } from "vitest";
import { keywordApp } from "../src/apps.ts";
describe("keywordApp trailing dots", () => {
  test("repeated trailing dots still name the app", () => {
    expect(keywordApp("www.slop.date..")).toBe("slop");
    expect(keywordApp("join slop...")).toBe("slop");
  });
});
