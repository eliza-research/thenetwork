import { describe, expect, test } from "vitest";
import { spawnProcess, spawnProcessSync } from "../src/runtime/process.ts";

describe("core-spawn-blank-command", () => {
  test("core-spawn-blank-command", () => {
    { expect(() => spawnProcess(["  "])).toThrow(/needs a command/); expect(() => spawnProcessSync([""])).toThrow(/needs a command/); }
    { const r = spawnProcessSync(["node", "-e", "process.exit(0)"]); expect(r.success).toBe(true); }
  });
});
