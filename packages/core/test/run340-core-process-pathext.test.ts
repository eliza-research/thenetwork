import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("core-process-pathext", () => {
  test("core-process-pathext", () => {
    const source = readFileSync(new URL("../src/runtime/process.ts", import.meta.url), "utf8"); expect(source).toContain("PATHEXT"); expect(source).toContain(".BAT");
    expect(source).toContain("findExecutable");
  });
});
