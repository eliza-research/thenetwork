// Exercise the operator wrapper as a child process with recording package-manager commands.
// This test never loads Wrangler, reads credentials, authenticates or contacts Cloudflare.
import { findExecutable, spawnProcessSync } from "../packages/core/src/runtime/process.ts";
import { expect, test } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Wrangler OS-session opt-in preserves context and account/deploy guards", () => {
  const bash = findExecutable("bash");
  if (!bash) throw new Error("This integration test needs Bash on PATH (Git Bash on Windows).");
  const root = mkdtempSync(join(tmpdir(), "ntwrk wrangler cli-"));
  const home = "/synthetic-wrangler-home";
  try {
    // The wrapper prefers Corepack when installed. Intercept both paths so even
    // a host with /usr/bin/corepack records argv without fetching a package.
    for (const command of ["pnpm", "corepack"]) {
      const cli = join(root, command);
      writeFileSync(cli, '#!/bin/bash\nprintf \'context=%s\\naccount=%s\\n\' "${XDG_CONFIG_HOME-UNSET}" "$CLOUDFLARE_ACCOUNT_ID"\nprintf \'arg=%s\\n\' "$@"\n');
      chmodSync(cli, 0o700);
    }
    // Let Bash derive its own PATH from cwd: native Windows drive letters cannot
    // be inserted into a colon-separated POSIX PATH. Keep only the recording commands
    // and shell tools, with no inherited login files or provider environment.
    const invoke = (extra: Record<string, string>, args = ["whoami"]) => spawnProcessSync(
      [bash, "--noprofile", "--norc", "-c", 'export PATH="$PWD:/usr/bin:/bin"; exec bash "$@"', "wrangler-test",
        join(import.meta.dirname, "../scripts/wrangler.sh").replaceAll("\\", "/"), ...args],
      { cwd: root, env: { HOME: home, CLOUDFLARE_ACCOUNT_ID: "synthetic-account", ...extra } },
    );
    const normal = invoke({});
    expect(normal.exitCode, normal.stderr.toString()).toBe(0);
    expect(normal.stdout.toString()).toContain(`context=${home}/.config/wrangler-ntwrk`);
    const os = invoke({ NTWRK_WRANGLER_USE_OS_SESSION: "1" });
    expect(os.exitCode).toBe(0);
    expect(os.stdout.toString()).toContain("context=UNSET");
    const explicit = invoke({ NTWRK_WRANGLER_USE_OS_SESSION: "1", XDG_CONFIG_HOME: root + "/operator-context" });
    expect(explicit.stdout.toString()).toContain(`context=${root}/operator-context`);
    expect(explicit.stdout.toString()).toContain("account=synthetic-account");
    expect(invoke({ NTWRK_WRANGLER_USE_OS_SESSION: "1", CLOUDFLARE_ACCOUNT_ID: "" }).exitCode).toBe(2);
    const choices: Record<string, string>[] = [{}, { NTWRK_WRANGLER_USE_OS_SESSION: "1" }];
    for (const choice of choices) {
      const denied = invoke(choice, ["pages", "deploy", "synthetic-dist"]);
      expect(denied.exitCode).toBe(3);
      expect(denied.stdout.toString()).toBe("");
      const approved = invoke({ ...choice, NTWRK_ALLOW_DEPLOY: "1" }, ["pages", "deploy", "synthetic-dist"]);
      expect(approved.exitCode).toBe(0);
      expect(approved.stdout.toString()).toContain("arg=pages\narg=deploy\narg=synthetic-dist");
      expect(invoke(choice, ["pages", "project", "list"]).exitCode).toBe(0);
      for (const [kind, read, ...writes] of [
        ["lifecycle", "list", "add", "remove", "set"],
        ["domain", "list", "add", "remove"],
        ["dev-url", "get", "enable", "disable"],
      ] as const) {
        const args = ["r2", "bucket", kind, read, "synthetic-backups"];
        const inspection = invoke(choice, args);
        expect(inspection.exitCode).toBe(0);
        expect(inspection.stdout.toString()).toContain(args.map(arg => `arg=${arg}`).join("\n"));
        for (const write of writes) {
          const mutation = invoke(choice, ["r2", "bucket", kind, write, "synthetic-backups"]);
          expect(mutation.exitCode).toBe(3);
          expect(mutation.stdout.toString()).toBe("");
        }
      }
      expect(invoke(choice, ["deploy", "--dry-run", "--no-dry-run"]).exitCode).toBe(3);
      expect(invoke(choice, ["deploy", "--dry-run", "--dryRun=false"]).exitCode).toBe(3);
      expect(invoke(choice, ["deploy", "--dry-run", "--no-dryRun"]).exitCode).toBe(3);
      expect(invoke(choice, ["--help", "--no-help", "deploy"]).exitCode).toBe(3);
      expect(invoke(choice, ["--help", "false", "deploy"]).exitCode).toBe(3);
      expect(invoke(choice, ["--help=false", "deploy"]).exitCode).toBe(3);
      expect(invoke(choice, ["dev", "--remote=1"]).exitCode).toBe(3);
      expect(invoke(choice, ["dev", "--tunnel"]).exitCode).toBe(3);
      expect(invoke(choice, ["dev", "--tunnel=true"]).exitCode).toBe(3);
      expect(invoke(choice, ["dev", "--tunnel-name", "synthetic-tunnel", "--tunnel"]).exitCode).toBe(3);
      expect(invoke(choice, ["pages", "dev", "--tunnel"]).exitCode).toBe(3);
      expect(invoke(choice, ["dev", "--no-tunnel", "--tunnel"]).exitCode).toBe(3);
      expect(invoke(choice, ["dev", "--tunnel", "--no-tunnel"]).exitCode).toBe(0);
      expect(invoke(choice, ["dev", "--tunnel=false"]).exitCode).toBe(0);
      expect(invoke(choice, ["dev", "--tunnel", "false"]).exitCode).toBe(0);
      expect(invoke(choice, ["dev", "--ip", "0.0.0.0"]).exitCode).toBe(3);
      expect(invoke(choice, ["dev", "--ip=0.0.0.0"]).exitCode).toBe(3);
      expect(invoke(choice, ["dev", "--ip", "::"]).exitCode).toBe(3);
      expect(invoke(choice, ["pages", "dev", "--ip", "192.168.1.5"]).exitCode).toBe(3);
      expect(invoke(choice, ["dev", "--ip", "127.0.0.1", "--ip", "0.0.0.0"]).exitCode).toBe(3);
      expect(invoke(choice, ["dev", "--ip", "127.0.0.1"]).exitCode).toBe(0);
      expect(invoke(choice, ["dev", "--ip=localhost"]).exitCode).toBe(0);
      expect(invoke(choice, ["dev", "--ip", "0.0.0.0", "--ip", "::1"]).exitCode).toBe(0);
      expect(invoke(choice, ["--help", "deploy"]).exitCode).toBe(0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
