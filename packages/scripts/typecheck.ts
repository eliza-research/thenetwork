import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");
const TURBO = join(ROOT, ".vibestack/node_modules/.bin/turbo");

const ready = spawnSync(process.execPath, [join(ROOT, "packages/eliza-harness/src/cli.ts"), "--ready"], {
  cwd: ROOT,
  stdio: "inherit",
});
if (ready.status !== 0) {
  process.exit(ready.status ?? 1);
}

const turboTasks = [
  "//#typecheck:root",
  "//#typecheck:sites",
  "//#typecheck:observatory",
  "//#typecheck:observatory-deploy",
  "//#typecheck:alchemy",
  "//#typecheck:marketing",
  "@thenetwork/site#typecheck",
  "@thenetwork/ui#typecheck",
];

if (process.env.DISABLE_TURBO !== "1" && existsSync(TURBO)) {
  const res = spawnSync(TURBO, ["run", ...turboTasks, "--log-order=grouped"], {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, TURBO_TELEMETRY_DISABLED: "1" },
  });
  process.exit(res.status ?? 1);
}

const targets: readonly { name: string; args: readonly string[] }[] = [
  { name: "root", args: ["--noEmit", "-p", "."] },
  { name: "observatory", args: ["--noEmit", "-p", "apps/observatory/tsconfig.json"] },
  { name: "observatory-deploy", args: ["--noEmit", "-p", "apps/observatory/deploy"] },
  { name: "alchemy", args: ["--noEmit", "-p", "packages/deploy/tsconfig.alchemy.json"] },
  { name: "sites", args: ["--noEmit", "-p", "apps/site/tsconfig.tools.json"] },
  { name: "site", args: ["--noEmit", "-p", "apps/site"] },
  { name: "ui", args: ["--noEmit", "-p", "packages/ui"] },
  { name: "marketing", args: ["--noEmit", "-p", "apps/marketing/tsconfig.json"] },
];

const results = await Promise.all(
  targets.map(
    (target) =>
      new Promise<{ name: string; code: number; out: string }>((resolveTarget) => {
        const child = spawn(
          process.execPath,
          ["--max-old-space-size=4096", join(ROOT, "node_modules/typescript/bin/tsc"), ...target.args],
          { cwd: ROOT, env: process.env, stdio: ["ignore", "pipe", "pipe"] },
        );
        const chunks: Buffer[] = [];
        child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
        child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
        child.on("error", (err) => resolveTarget({ name: target.name, code: 1, out: err.message }));
        child.on("close", (code) =>
          resolveTarget({ name: target.name, code: code ?? 1, out: Buffer.concat(chunks).toString("utf8") }),
        );
      }),
  ),
);

let failed = false;
for (const r of results) {
  if (r.code !== 0) {
    failed = true;
    process.stderr.write(`\n[typecheck:${r.name}] failed (exit ${r.code}):\n${r.out}\n`);
  }
}
process.exit(failed ? 1 : 0);
