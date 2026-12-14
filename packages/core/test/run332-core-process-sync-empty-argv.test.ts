import { describe, expect, test } from "vitest";
import { spawnProcessSync } from "../src/runtime/process.ts";

describe("core-process-sync-empty-argv", () => {
  test("core-process-sync-empty-argv", () => {
    expect(() => spawnProcessSync([])).toThrow(/spawnProcessSync requires a command/); expect(() => spawnProcessSync(["  "])).toThrow(/spawnProcessSync requires a command/);
    expect(spawnProcessSync(["node", "-e", "process.stdout.write(\"ok\")"]).stdout.toString()).toBe("ok");
  });
});
