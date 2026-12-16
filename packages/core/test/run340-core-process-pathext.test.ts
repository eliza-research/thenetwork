import { describe, expect, test } from "vitest";
import { join } from "node:path";
import { executableCandidates } from "../src/runtime/process.ts";

describe("core-process-pathext", () => {
  test("core-process-pathext", () => {
    const dir = join("tools", "bin");
    const win = executableCandidates("tool", "win32", dir, ".COM;.EXE;.BAT;.CMD");
    expect(win).toEqual([join(dir, "tool"), join(dir, "tool.com"), join(dir, "tool.exe"), join(dir, "tool.bat"), join(dir, "tool.cmd")]);
    expect(executableCandidates("tool", "linux", dir, ".COM;.EXE;.BAT;.CMD")).toEqual([join(dir, "tool")]);
    expect(executableCandidates("tool.exe", "win32", dir, ".COM;.EXE;.BAT;.CMD")).toEqual([join(dir, "tool.exe")]);
    expect(executableCandidates("tool", "win32", dir, ".CMD;.BAT")).toEqual([join(dir, "tool"), join(dir, "tool.cmd"), join(dir, "tool.bat")]);
  });
});
