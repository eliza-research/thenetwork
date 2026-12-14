import { describe, expect, test } from "vitest";
import { parseVitestListOutput } from "./vitest-shard.ts";

describe("parseVitestListOutput canonical paths", () => {
  test("the same test file in relative, dotted and absolute spellings is listed once", () => {
    const out = [
      "packages/core/test/a.test.ts",
      "./packages/core/test/a.test.ts",
      "[integration] packages//core/./test/a.test.ts",
      "/repo/packages/core/test/a.test.ts",
      "packages/core/test/b.test.ts",
    ].join("\n");
    expect(parseVitestListOutput(out, "/repo")).toEqual([
      "packages/core/test/a.test.ts",
      "packages/core/test/b.test.ts",
    ]);
  });

  test("a path outside the root is still left out", () => {
    const out = ["../outside.test.ts", "/elsewhere/x.test.ts", "packages/core/test/a.test.ts", "not a test"].join("\n");
    expect(parseVitestListOutput(out, "/repo")).toEqual(["packages/core/test/a.test.ts"]);
  });
});
