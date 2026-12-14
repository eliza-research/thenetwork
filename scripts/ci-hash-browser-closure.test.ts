import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { browserTestClosure } from "./ci-hash.ts";

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function fixture(): string {
  root = mkdtempSync(join(tmpdir(), "browser-closure-"));
  mkdirSync(join(root, "tests/e2e"), { recursive: true });
  mkdirSync(join(root, "shared"), { recursive: true });
  writeFileSync(join(root, "tests/e2e/plain.test.ts"), "export {};\n");
  writeFileSync(join(root, "tests/e2e/module.test.mts"), "export {};\n");
  writeFileSync(join(root, "shared/linked.test.ts"), "export {};\n");
  symlinkSync(join(root, "shared/linked.test.ts"), join(root, "tests/e2e/linked.test.ts"));
  writeFileSync(join(root, "tests/e2e/helper.ts"), "export {};\n");
  return root;
}

describe("browserTestClosure finds every browser test file", () => {
  test("module tests and symlinked tests are in the closure", () => {
    const closure = browserTestClosure(fixture());
    expect(closure.has("tests/e2e/module.test.mts")).toBe(true);
    expect(closure.has("tests/e2e/linked.test.ts")).toBe(true);
  });

  test("plain tests are in and helpers are not roots", () => {
    const closure = browserTestClosure(fixture());
    expect(closure.has("tests/e2e/plain.test.ts")).toBe(true);
    expect(closure.has("tests/e2e/helper.ts")).toBe(false);
  });
});
