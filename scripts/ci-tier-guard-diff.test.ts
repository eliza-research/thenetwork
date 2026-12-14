import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const script = join(import.meta.dirname, "ci-tier-guard.ts");

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function makeRepo(commits: number): string {
  const dir = mkdtempSync(join(tmpdir(), "ci-tier-guard-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "guard@test.invalid"]);
  git(dir, ["config", "user.name", "guard test"]);
  writeFileSync(join(dir, "README.md"), "base\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "base"]);
  if (commits > 1) {
    mkdirSync(join(dir, "prompts"));
    writeFileSync(join(dir, "prompts", "judge.md"), "changed\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-qm", "touch a protected prompt"]);
  }
  return dir;
}

function runGuard(cwd: string, extra: string[] = []): { status: number | null; output: string } {
  const result = spawnSync(
    process.execPath,
    [script, "--base", "origin/no-such-base", "--no-codeowners", ...extra],
    { cwd, encoding: "utf8", env: { ...process.env, GITHUB_BASE_REF: "" } },
  );
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe("ci-tier-guard git diff reading", () => {
  test("an unreadable diff blocks instead of passing as no changes", () => {
    const dir = makeRepo(1);
    try {
      const result = runGuard(dir);
      expect(result.status).not.toBe(0);
      expect(result.output).toContain("could not read the change diff");
      expect(result.output).not.toContain("PASS");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an unknown base falls back to the head commit diff", () => {
    const dir = makeRepo(2);
    try {
      const result = runGuard(dir, ["--autonomous"]);
      expect(result.output).toContain("tier=Tier2Protected");
      expect(result.status).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
