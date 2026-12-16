import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

test("formal shard restore does not write a receipt through a linked .incoming file", () => {
  const identity = spawnSync("git", ["rev-parse", "--absolute-git-dir", "HEAD"], { encoding: "utf8" });
  expect(identity.status, identity.stderr).toBe(0);
  const [gitDir, source] = identity.stdout.trim().split("\n");
  const dir = mkdtempSync(join(tmpdir(), "formal-shard-incoming-"));
  try {
    const receipt = `action-${"a".repeat(24)}.json.gz`;
    const payload = Buffer.from("receipt-bytes");
    const scripts = join(dir, "scripts");
    const bundle = join(dir, "bundle");
    const cache = join(dir, ".spec-cache", "formal");
    mkdirSync(scripts);
    mkdirSync(join(bundle, "raw"), { recursive: true });
    mkdirSync(cache, { recursive: true });
    writeFileSync(
      join(scripts, "precompute-formal-shard.ts"),
      'console.log(JSON.stringify({ index: 2, count: 4, modules: ["m"] }));\n',
    );
    writeFileSync(join(bundle, "raw", receipt), payload);
    writeFileSync(join(bundle, "manifest.json"), JSON.stringify({
      source,
      run: "1",
      attempt: "1",
      assignment: { index: 2, count: 4, modules: ["m"] },
      actions: {
        [receipt]: { bytes: payload.length, sha256: createHash("sha256").update(payload).digest("hex") },
      },
    }));
    // The cache directory comes back from actions/cache, so a stale
    // .incoming entry can be a link pointing outside it.
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "do not touch");
    symlinkSync(victim, join(cache, `${receipt}.incoming`));

    const restore = spawnSync(
      "python3",
      [join(import.meta.dirname, "formal-shard-artifacts.py"), "--shard", "2", "4", "restore", bundle],
      {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, GIT_DIR: gitDir, GITHUB_SHA: source, GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1" },
      },
    );
    expect(restore.status, restore.stdout + restore.stderr).toBe(0);
    expect(readFileSync(victim, "utf8")).toBe("do not touch");
    expect(lstatSync(join(cache, receipt)).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(cache, receipt))).toEqual(payload);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
