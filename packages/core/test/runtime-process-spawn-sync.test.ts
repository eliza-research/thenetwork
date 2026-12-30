import { describe, expect, test } from "vitest";
import { spawnProcessSync } from "../src/runtime/process.ts";

describe("spawnProcessSync", () => {
  test("returns output larger than Node's default 1 MiB maxBuffer instead of killing the child", () => {
    const size = 2 * 1024 * 1024;
    const result = spawnProcessSync([
      process.execPath,
      "-e",
      `process.stdout.write("x".repeat(${size})); process.stderr.write("y".repeat(${size}))`,
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.success).toBe(true);
    expect(result.stdout.length).toBe(size);
    expect(result.stderr.length).toBe(size);
  });
});
