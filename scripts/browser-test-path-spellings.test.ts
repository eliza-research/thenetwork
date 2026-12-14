import { describe, expect, test } from "vitest";
import { fileWeight, isBrowserTestFile } from "./vitest-shard.ts";

describe("shard path spellings", () => {
  test("equivalent spellings of a browser test path classify the same", () => {
    expect(isBrowserTestFile("packages/mock-services/test/x.test.ts")).toBe(true);
    expect(isBrowserTestFile("/packages/mock-services/test/x.test.ts")).toBe(true);
    expect(isBrowserTestFile("././packages/mock-services/test/x.test.ts")).toBe(true);
    expect(isBrowserTestFile("packages/mock-services/test/../test/x.test.ts")).toBe(true);
    expect(isBrowserTestFile("packages\\mock-services\\test\\x.test.ts")).toBe(true);
  });

  test("paths that resolve elsewhere stay out and heavy weights still resolve", () => {
    expect(isBrowserTestFile("packages/mock-services/test/../../ui/test/x.test.ts")).toBe(false);
    expect(isBrowserTestFile("packages/ui/test/x.test.ts")).toBe(false);
    expect(fileWeight("/packages/network/test/crossapp.test.ts")).toBe(60);
    expect(fileWeight("packages/network/./test/crossapp.test.ts")).toBe(60);
    expect(isBrowserTestFile("../packages/mock-services/test/x.test.ts")).toBe(false);
    expect(isBrowserTestFile("a/../../packages/mock-services/test/x.test.ts")).toBe(false);
    expect(fileWeight("../../packages/network/test/crossapp.test.ts")).toBe(1);
  });
});
