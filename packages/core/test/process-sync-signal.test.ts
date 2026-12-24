import { describe, expect, test } from "vitest";
import { spawnProcessSync } from "../src/runtime/process.ts";

describe("spawnProcessSync failure reasons", () => {
  test("a signalled command names the signal in stderr", () => {
    if (process.platform === "win32") return;
    const r = spawnProcessSync([process.execPath, "-e", "process.kill(process.pid, 'SIGTERM')"]);
    expect(r.success).toBe(false);
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("terminated by signal SIGTERM");
  });

  test("an unspawnable command names the spawn error in stderr", () => {
    const r = spawnProcessSync(["thenetwork-no-such-command-0615"]);
    expect(r.success).toBe(false);
    expect(r.stderr.toString()).toContain("ENOENT");
  });

  test("a command that runs keeps its own stderr and status", () => {
    const r = spawnProcessSync([process.execPath, "-e", "console.error('boom'); process.exit(3)"]);
    expect(r.exitCode).toBe(3);
    expect(r.stderr.toString()).toContain("boom");
    expect(r.stderr.toString()).not.toContain("terminated by signal");
  });
});
