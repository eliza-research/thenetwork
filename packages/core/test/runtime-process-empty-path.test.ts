import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { findExecutable } from "../src/runtime/process.ts";

describe("findExecutable with empty PATH entries", () => {
  const savedPath = process.env.PATH;
  const savedCwd = process.cwd();
  const dirs: string[] = [];

  afterEach(() => {
    process.env.PATH = savedPath;
    process.chdir(savedCwd);
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test("PATH='' does not find an executable sitting in the working directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "findexec-cwd-"));
    dirs.push(dir);
    const planted = join(dir, "pg_ctl");
    writeFileSync(planted, "#!/bin/sh\nexit 0\n");
    chmodSync(planted, 0o755);
    process.chdir(dir);
    process.env.PATH = "";
    expect(findExecutable("pg_ctl")).toBeNull();
    process.env.PATH = delimiter;
    expect(findExecutable("pg_ctl")).toBeNull();
  });

  test("a real PATH entry after an empty one is still searched", () => {
    const dir = mkdtempSync(join(tmpdir(), "findexec-real-"));
    dirs.push(dir);
    const real = join(dir, "pg_ctl");
    writeFileSync(real, "#!/bin/sh\nexit 0\n");
    chmodSync(real, 0o755);
    process.env.PATH = ["", dir].join(delimiter);
    expect(findExecutable("pg_ctl")).toBe(real);
  });
});
