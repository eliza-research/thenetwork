import { describe, expect, test } from "vitest";
import { findExecutable } from "../src/runtime/process.ts";

describe("core-findexec-padded-path", () => {
  test("core-findexec-padded-path", () => {
    { expect(findExecutable(` ${process.execPath} `)).toBe(process.execPath); expect(findExecutable("   ")).toBeNull(); }
    { expect(findExecutable(process.execPath)).toBe(process.execPath); }
  });
});
