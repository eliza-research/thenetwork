import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { findExecutable } from "../src/runtime/process.ts";

describe("findExecutable", () => {
  const dirs: string[] = [];
  const savedPath = process.env.PATH;

  afterEach(() => {
    process.env.PATH = savedPath;
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test("skips a directory that shares the program's name and finds the real executable later in PATH", () => {
    const first = mkdtempSync(join(tmpdir(), "findexec-first-"));
    const second = mkdtempSync(join(tmpdir(), "findexec-second-"));
    dirs.push(first, second);
    mkdirSync(join(first, "pg_ctl"));
    const real = join(second, "pg_ctl");
    writeFileSync(real, "#!/bin/sh\nexit 0\n");
    chmodSync(real, 0o755);
    process.env.PATH = [first, second].join(delimiter);
    expect(findExecutable("pg_ctl")).toBe(real);
  });

  test("returns null when the only match in PATH is a directory", () => {
    const only = mkdtempSync(join(tmpdir(), "findexec-only-"));
    dirs.push(only);
    mkdirSync(join(only, "pg_ctl"));
    process.env.PATH = only;
    expect(findExecutable("pg_ctl")).toBeNull();
  });
});
