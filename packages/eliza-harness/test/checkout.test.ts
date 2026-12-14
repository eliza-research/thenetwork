import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { pinProblems } from "../src/checkout.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function preparedFixture(linkTarget: "root" | "wrong"): { repoRoot: string; root: string; wrong: string } {
  const base = mkdtempSync(path.join(tmpdir(), "eliza-harness-pin-"));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const repoRoot = path.join(base, "repo");
  const root = path.join(base, "eliza");
  const wrong = path.join(base, "wrong");
  mkdirSync(wrong, { recursive: true });

  const deps = { effect: "1.0.0", "vibelang-runtime": "1.0.0" };
  writeJson(path.join(repoRoot, "packages", "core", "package.json"), {
    name: "@thenetwork/core",
    dependencies: deps,
  });
  writeJson(path.join(root, "packages", "core", "package.json"), { name: "@elizaos/core" });
  writeJson(path.join(root, "packages", "plugin-network", "package.json"), {
    name: "@elizaos/plugin-network",
    dependencies: deps,
  });
  for (const pkg of ["core", "plugin-network"]) {
    const dist = path.join(root, "packages", pkg, "dist", "src");
    mkdirSync(dist, { recursive: true });
    writeFileSync(path.join(dist, "index.js"), "", "utf8");
    writeFileSync(path.join(dist, "index.d.ts"), "", "utf8");
  }
  writeFileSync(path.join(root, ".gitignore"), "packages/*/dist/\n.thenetwork/\n", "utf8");

  git(root, ["init", "-q"]);
  git(root, ["add", "-A"]);
  git(root, ["-c", "user.email=test@example.com", "-c", "user.name=test", "commit", "-qm", "fixture"]);
  const commit = git(root, ["rev-parse", "HEAD"]);

  writeJson(path.join(root, ".thenetwork", "ready.json"), {
    commit,
    packages: ["@elizaos/core", "@elizaos/plugin-network"],
  });
  writeJson(path.join(repoRoot, "eliza.lock.json"), {
    remote: "https://github.com/elizaOS/eliza.git",
    branch: "develop",
    commit,
  });
  symlinkSync(linkTarget === "root" ? root : wrong, path.join(repoRoot, ".eliza"), "dir");

  const previous = process.env.NETWORK_ELIZA_DIR;
  process.env.NETWORK_ELIZA_DIR = root;
  cleanups.push(() => {
    if (previous === undefined) delete process.env.NETWORK_ELIZA_DIR;
    else process.env.NETWORK_ELIZA_DIR = previous;
  });

  return { repoRoot, root, wrong };
}

describe("pinProblems", () => {
  test("reports a .eliza symlink that points elsewhere and leaves it untouched", () => {
    const { repoRoot, root, wrong } = preparedFixture("wrong");

    const problems = pinProblems({ offline: true, repoRoot });

    expect(problems).toEqual([
      `.eliza symlink (${path.join(repoRoot, ".eliza")}) does not resolve to ${root}`,
    ]);
    expect(readlinkSync(path.join(repoRoot, ".eliza"))).toBe(wrong);
  });

  test("accepts a prepared checkout whose .eliza symlink points at the pinned root", () => {
    const { repoRoot } = preparedFixture("root");

    expect(pinProblems({ offline: true, repoRoot })).toEqual([]);
  });
});
