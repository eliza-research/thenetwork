import { describe, expect, test } from "vitest";
import { spawnProcess } from "../src/runtime/process.ts";

describe("core-process-empty-argv", () => {
  test("core-process-empty-argv", () => {
    expect(() => spawnProcess([])).toThrow("spawnProcess requires a command");
    expect(() => spawnProcess(["  "])).toThrow("spawnProcess requires a command");
  });
});
