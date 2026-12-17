import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-photo-upload-duplicate-refusals", () => {
  test("ui-photo-upload-duplicate-refusals", () => {
    const source = readFileSync(new URL("../src/components/PhotoUploadPageView.tsx", import.meta.url), "utf8");
    expect(source).toContain("savedTitle");
    expect(source).toContain("new Set(fileNames.filter((name) => name.trim()))");
  });
});
