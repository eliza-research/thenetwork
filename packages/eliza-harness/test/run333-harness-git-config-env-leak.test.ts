import { describe, expect, test } from "vitest";
import { runCommand } from "../src/checkout.ts";

describe("harness-git-config-env-leak", () => {
  test("harness-git-config-env-leak", () => {
    const poison = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_CONFIG_COUNT", "GIT_SSH_COMMAND"]; const saved = Object.fromEntries([...poison, "RUN334_MARKER"].map(k => [k, process.env[k]])); for (const k of poison) process.env[k] = "/evil"; process.env.RUN334_MARKER = "ok"; try { const out = JSON.parse(runCommand(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"]).stdout); for (const k of poison) expect(out[k]).toBeUndefined(); expect(out.RUN334_MARKER).toBe("ok"); const minimal = JSON.parse(runCommand(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"], { env: { GIT_DIR: "/evil", ONLY_THIS: "1" } }).stdout); expect(minimal).toEqual({ ONLY_THIS: "1" }); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
    expect(runCommand(process.execPath, ["-e", "process.stdout.write(\"ran\")"]).stdout).toBe("ran");
  });
});
