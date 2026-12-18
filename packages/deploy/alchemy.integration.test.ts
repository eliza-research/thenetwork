// Exercise the operator wrapper as a child process against a recording stub
// binary. This test never loads Alchemy, reads credentials, authenticates or
// contacts Cloudflare: the wrapper is copied into a temp tree whose
// node_modules/.bin/alchemy is the stub it prefers.
import { findExecutable, spawnProcessSync } from "../core/src/runtime/process.ts";
import { expect, test } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Alchemy guard refuses a mutating command word after a read-only command", () => {
  const bash = findExecutable("bash");
  if (!bash) throw new Error("This integration test needs Bash on PATH (Git Bash on Windows).");
  const root = mkdtempSync(join(tmpdir(), "ntwrk alchemy cli-"));
  try {
    mkdirSync(join(root, "packages", "deploy"), { recursive: true });
    mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
    const wrapper = join(root, "packages", "deploy", "alchemy.sh");
    writeFileSync(wrapper, readFileSync(join(import.meta.dirname, "alchemy.sh")));
    const stub = join(root, "node_modules", ".bin", "alchemy");
    writeFileSync(stub, "#!/bin/bash\nprintf 'arg=%s\\n' \"$@\"\n");
    chmodSync(stub, 0o700);
    const invoke = (args: string[]) => spawnProcessSync(
      [bash, "--noprofile", "--norc", wrapper.replaceAll("\\", "/"), ...args],
      { cwd: root, env: { HOME: root, PATH: "/usr/bin:/bin" } },
    );
    for (const args of [
      ["plan", "deploy"],
      ["dev", "destroy"],
      ["provider", "check-env", "nuke"],
      ["", "deploy"],
      ["plan", "--", "destroy"],
      ["deploy"],
    ]) {
      const denied = invoke(args);
      expect(denied.exitCode, denied.stderr.toString()).toBe(3);
      expect(denied.stdout.toString()).toBe("");
    }
    for (const args of [
      ["plan"],
      ["plan", "--stage", "deploy"],
      ["provider", "check-env"],
      ["dev", "--config", "packages/deploy/alchemy.run.ts"],
    ]) {
      const allowed = invoke(args);
      expect(allowed.exitCode, allowed.stderr.toString()).toBe(0);
      expect(allowed.stdout.toString()).toContain(args.map(arg => `arg=${arg}`).join("\n"));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
