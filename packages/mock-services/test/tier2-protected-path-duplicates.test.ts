import { describe, expect, test } from "vitest";
import { findTier2ProtectedPaths } from "../src/services/corp-evolution.ts";

describe("findTier2ProtectedPaths duplicates", () => {
  test("the same protected path in several spellings is reported once", () => {
    expect(findTier2ProtectedPaths([
      "package.json", "./package.json", "package.json", "packages/../package.json",
    ])).toEqual(["package.json"]);
    expect(findTier2ProtectedPaths([
      ".github/workflows/ci.yml", ".github\\workflows\\ci.yml",
    ])).toEqual([".github/workflows/ci.yml"]);
  });

  test("distinct protected paths still report and plain paths do not", () => {
    expect(findTier2ProtectedPaths(["package.json", "spec/lock.json", "src/feature.ts"]))
      .toEqual(["package.json", "spec/lock.json"]);
    expect(findTier2ProtectedPaths(["src/feature.ts"])).toEqual([]);
  });
});
