// Exercise the operator wrapper as a child process with recording package commands.
// this test never loads Wrangler, reads credentials, authenticates or contacts Cloudflare.
import { findExecutable, spawnProcessSync } from "../packages/core/src/runtime/process.ts";
import { expect, test } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stagingSiteOrigins } from "../packages/platform/src/apps.ts";

type InvokeWrangler = (extra: Record<string, string>, args?: string[]) => ReturnType<typeof spawnProcessSync>;

function withRecordedWrangler(check: (invoke: InvokeWrangler, root: string, home: string) => void) {
  const bash = findExecutable("bash");
  if (!bash) throw new Error("This integration test needs Bash on PATH (Git Bash on Windows).");
  const root = mkdtempSync(join(tmpdir(), "ntwrk wrangler cli-"));
  const home = "/synthetic-wrangler-home";
  try {
    for (const name of ["corepack", "pnpm"]) {
      const cli = join(root, name);
      writeFileSync(cli, '#!/bin/bash\nprintf \'shim=%s\\ncontext=%s\\naccount=%s\\n\' "${0##*/}" "${XDG_CONFIG_HOME-UNSET}" "$CLOUDFLARE_ACCOUNT_ID"\nprintf \'arg=%s\\n\' "$@"\n');
      chmodSync(cli, 0o700);
    }
    // Let Bash derive its own PATH from cwd: native Windows drive letters cannot
    // be inserted into a colon-separated POSIX PATH. Keep only the recording CLI
    // and shell tools, with no inherited login files or provider environment.
    const invoke: InvokeWrangler = (extra, args = ["whoami"]) => spawnProcessSync(
      [bash, "--noprofile", "--norc", "-c", 'export PATH="$PWD:/usr/bin:/bin"; exec bash "$@"', "wrangler-test",
        join(import.meta.dirname, "../scripts/wrangler.sh").replaceAll("\\", "/"), ...args],
      { cwd: root, env: { HOME: home, CLOUDFLARE_ACCOUNT_ID: "synthetic-account", ...extra } },
    );
    check(invoke, root, home);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("Wrangler OS-session opt-in preserves context and account/deploy guards", () => {
  withRecordedWrangler((invoke, root, home) => {
    const normal = invoke({});
    expect(normal.exitCode).toBe(0);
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
      expect(invoke(choice, ["deploy", "--dry-run", "--no-dry-run"]).exitCode).toBe(3);
      expect(invoke(choice, ["deploy", "--dry-run", "--dryRun=false"]).exitCode).toBe(3);
      expect(invoke(choice, ["deploy", "--dry-run", "--no-dryRun"]).exitCode).toBe(3);
      expect(invoke(choice, ["--help", "--no-help", "deploy"]).exitCode).toBe(3);
      expect(invoke(choice, ["--help", "false", "deploy"]).exitCode).toBe(3);
      expect(invoke(choice, ["--help=false", "deploy"]).exitCode).toBe(3);
      expect(invoke(choice, ["dev", "--remote=1"]).exitCode).toBe(3);
      expect(invoke(choice, ["--help", "deploy"]).exitCode).toBe(0);
    }
  });
});

test.each([
  { args: ["pages", "project", "list"], exitCode: 0 },
  { args: ["deploy", "--dry-run"], exitCode: 0 },
  { args: ["deploy"], exitCode: 3 },
  { args: ["--config", "fixture.toml", "deploy"], exitCode: 3 },
])("LT-DEPLOY-07 wrapper exit $exitCode for $args", ({ args, exitCode }) => {
  withRecordedWrangler(invoke => {
    const result = invoke({}, args);
    expect(result.exitCode).toBe(exitCode);
    if (exitCode === 0) {
      const output = result.stdout.toString();
      expect(output).toMatch(/^shim=(corepack|pnpm)\n/);
      expect(output.trimEnd().split("\n").slice(-args.length)).toEqual(args.map(arg => `arg=${arg}`));
    } else {
      expect(result.stdout.toString()).toBe("");
      expect(result.stderr.toString()).toContain("refusing to run");
    }
  });
});

test.each(["DEPLOY_TARGET", "PLATFORM_ENV"])("LT-DEPLOY-07 rejects staging origins with production %s", flag => {
  const origins = { ntwrk: "https://network-staging.example" };
  const env = { PLATFORM_ENV: "staging", STAGING_SITE_ORIGINS: JSON.stringify(origins) };
  expect(stagingSiteOrigins(env)).toEqual(origins);
  expect(() => stagingSiteOrigins({ ...env, [flag]: "production" })).toThrow("STAGING_SITE_ORIGINS is for explicit staging only");
});
