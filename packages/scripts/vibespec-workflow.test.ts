import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, matchesGlob } from "node:path";
import { gzipSync } from "node:zlib";
import { expect, test } from "vitest";
import { isAlias, isMap, isSeq, parseDocument } from "yaml";
import { findExecutable, spawnProcessSync } from "../core/src/runtime/process.ts";

const workflow = parseDocument(readFileSync(new URL("../../.github/workflows/vibespec.yml", import.meta.url), "utf8"));

function jobSteps(job: string) {
  const steps = workflow.getIn(["jobs", job, "steps"], true);
  if (!isSeq(steps)) throw new Error(`Missing ${job} workflow steps`);
  return steps.items.map(step => isAlias(step) ? step.resolve(workflow) : step).filter(isMap);
}

function stepScript(job: string, id: string): string {
  const script = jobSteps(job).find(step => step.get("id") === id)?.get("run");
  if (typeof script !== "string") throw new Error(`Missing workflow script for ${id}`);
  return script;
}

function runStep(id: string, env: Record<string, string>): string {
  const bash = findExecutable("bash");
  if (!bash) throw new Error("This test needs Bash on PATH");
  const dir = mkdtempSync(join(tmpdir(), "vibespec-workflow-"));
  try {
    const output = join(dir, "output");
    writeFileSync(output, "");
    const result = spawnProcessSync([bash, "--noprofile", "--norc", "-e", "-c", stepScript("full-check", id)], {
      env: { ...env, GITHUB_OUTPUT: output },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return readFileSync(output, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("changes to journey workers, drivers and transport trigger conformance on push", () => {
  const paths = workflow.getIn(["on", "push", "paths"], true);
  if (!isSeq(paths)) throw new Error("Missing Vibestack push paths");
  const patterns = paths.toJSON();
  if (!patterns.every(pattern => typeof pattern === "string")) throw new Error("Expected string push paths");
  for (const file of [
    "packages/test/drivers/channelTransport.ts",
    "packages/test/drivers/shared/nodeJourney.ts",
    "packages/test/fixtures/savedProfileWorker.ts",
    "packages/test/fixtures/sharedLineConsentWorker.ts",
    "packages/test/counterexamples/soloConciergeJourney/0123456789ab.json",
    "packages/test/traces/channelTransport.jsonl",
    "packages/network/src/transport/tcpa-consent.ts",
  ]) {
    const last = patterns.findLast(pattern => matchesGlob(file, pattern.replace(/^!/, "")));
    expect(last?.startsWith("!"), file).toBe(false);
  }
});

const preparesEliza = (step: { get(key: string): unknown }) => step.get("uses") === "./.github/actions/setup-eliza";

function outputValue(outputs: string, name: string): string {
  const prefix = `${name}=`;
  const line = outputs.split("\n").find(value => value.startsWith(prefix));
  if (!line) throw new Error(`Missing workflow output ${name}`);
  return line.slice(prefix.length);
}

function eventBudgets(expression: unknown) {
  if (typeof expression === "string") {
    const [, scheduled, normal] = /\bgithub\.event_name\s*==\s*'schedule'\s*&&\s*(\d+)\s*\|\|\s*(\d+)\s*\}\}$/.exec(expression) ?? [];
    if (scheduled && normal) return { scheduled: Number(scheduled), normal: Number(normal) };
  }
  throw new Error("Expected workflow budgets for scheduled and normal runs");
}

test("only the full check prepares the pinned Eliza packages before formal verification", () => {
  const steps = jobSteps("full-check");
  const installIndex = steps.findIndex(step => step.get("run") === "pnpm install --frozen-lockfile");
  const deadlineIndex = steps.findIndex(step => step.get("name") === "Start the full verification deadline");
  const preparations = steps.filter(preparesEliza);
  expect(preparations).toHaveLength(1);
  const preparation = preparations[0]!;
  const prepareIndex = steps.indexOf(preparation);
  expect(installIndex).toBeGreaterThanOrEqual(0);
  expect(prepareIndex).toBeGreaterThan(installIndex);
  expect(prepareIndex).toBeLessThan(deadlineIndex);
  expect(preparation.has("if")).toBe(false);
  for (const job of ["generation", "browser"]) {
    expect(jobSteps(job).some(preparesEliza)).toBe(false);
  }
});

test.each(["scheduled", "normal"] as const)("the %s job leaves time for Eliza preparation, verification, and cleanup", profile => {
  const steps = jobSteps("full-check");
  const prepareMinutes = steps.find(preparesEliza)?.get("timeout-minutes");
  if (typeof prepareMinutes !== "number") throw new Error("Missing Eliza preparation timeout");
  const deadline = steps.find(step => step.get("name") === "Start the full verification deadline");
  const jobMinutes = eventBudgets(workflow.getIn(["jobs", "full-check", "timeout-minutes"]))[profile];
  const verificationSeconds = eventBudgets(deadline?.getIn(["env", "BUDGET"]))[profile];
  const setupAndCleanupSeconds = 3 * 60;
  expect((jobMinutes - prepareMinutes) * 60).toBeGreaterThanOrEqual(verificationSeconds + setupAndCleanupSeconds);
});

test("a formal cache bypasses PR precompute only for the same completed simulation profile and inputs", () => {
  const archive = (profile: string, inputs: string) => runStep("formal-keys", {
    RESTORE: "true", TOOLS: "Linux-X64-toolchain", PROFILE: profile, FORMAL_INPUTS: inputs,
  });
  const normal = archive("normal", "current");
  const complete = outputValue(normal, "complete");
  const nightlyKey = `${outputValue(archive("nightly", "current"), "complete")}1-1`;
  const staleKey = `${outputValue(archive("normal", "previous"), "complete")}1-1`;
  const checkpoint = `${outputValue(normal, "checkpoint")}1-1`;
  const precompute = (matched: string, cold = "false") => runStep("shards", {
    ENABLED: "true", COLD: cold, MATCHED: matched, COMPLETE: complete,
  });

  expect(precompute(nightlyKey)).toBe("enabled=true\n");
  expect(precompute(staleKey)).toBe("enabled=true\n");
  expect(precompute(checkpoint)).toBe("enabled=true\n");
  expect(precompute("")).toBe("enabled=true\n");
  expect(precompute(`${complete}1-1`)).toBe("");
  expect(precompute(`${complete}1-1`, "true")).toBe("enabled=true\n");
});

test.each(["full-check", "formal-shard"])("%s reuses the previous PR checkpoint ahead of the old develop archive", job => {
  const outputs = runStep("formal-keys", {
    RESTORE: "true", TOOLS: "Linux-X64-toolchain", PROFILE: "normal", FORMAL_INPUTS: "current",
  });
  const mergedRef = "refs/pull/1144/merge";
  const develop = "refs/heads/develop";
  const checkpoint = {
    ref: mergedRef, key: `${outputValue(outputs, "checkpoint")}46647698274-1`, createdAt: "2026-12-01T15:51:20Z",
  };
  const oldComplete = {
    ref: develop, key: `${outputValue(outputs, "complete_v4")}previous-46262765331-1`, createdAt: "2026-11-29T13:15:15Z",
  };
  const earlierCheckpoint = {
    ...checkpoint, key: `${outputValue(outputs, "checkpoint")}46500000000-1`, createdAt: "2026-12-01T10:00:00Z",
  };
  const currentComplete = {
    ...oldComplete, key: `${outputValue(outputs, "complete")}46810000000-1`,
  };
  const currentRun = "46821006325";
  const sameRun = { ...checkpoint, key: `${outputValue(outputs, "checkpoint")}${currentRun}-1` };
  const legacy = { ...oldComplete, key: `${outputValue(outputs, "legacy")}previous` };
  const expand = (value: string, attempt: string) => value
    .replaceAll(/\$\{\{ steps\.formal-keys\.outputs\.(\w+) \}\}/g, (_match, name: string) => outputValue(outputs, name))
    .replaceAll("${{ github.run_id }}", currentRun)
    .replaceAll("${{ github.run_attempt }}", attempt);
  const restore = (id: string, caches: (typeof checkpoint)[], attempt = "1") => {
    const step = jobSteps(job).find(candidate => candidate.get("id") === id);
    const primary = step?.getIn(["with", "key"]);
    const fallback = step?.getIn(["with", "restore-keys"]);
    if (typeof primary !== "string" || typeof fallback !== "string") throw new Error(`Missing cache lookup for ${id}`);
    const keys = [primary, ...fallback.trim().split("\n")].map(key => expand(key, attempt));
    for (const ref of [mergedRef, develop]) {
      const branch = caches.filter(cache => cache.ref === ref)
        .sort((first, second) => second.createdAt.localeCompare(first.createdAt));
      for (const key of keys) {
        const selected = branch.find(cache => cache.key === key) ?? branch.find(cache => cache.key.startsWith(key));
        if (selected) return selected.key;
      }
    }
  };
  const archives = [oldComplete, earlierCheckpoint, checkpoint];
  const restoreForNewRun = (caches: (typeof checkpoint)[]) =>
    restore("formal-complete", caches) ?? restore("formal-previous", caches) ?? restore("formal-legacy", caches);

  expect(restore("formal-retry", [...archives, sameRun, currentComplete], "2")).toBe(sameRun.key);
  expect(restoreForNewRun([...archives, currentComplete])).toBe(currentComplete.key);
  const selected = restoreForNewRun(archives);
  expect(selected).toBe(checkpoint.key);
  expect(restoreForNewRun([legacy])).toBe(legacy.key);
  expect(restoreForNewRun([oldComplete, { ...checkpoint, ref: "refs/pull/1199/merge" }])).toBe(oldComplete.key);
  expect(runStep("shards", {
    ENABLED: "true", COLD: "false", MATCHED: selected ?? "", COMPLETE: outputValue(outputs, "complete"),
  })).toBe("enabled=true\n");
});

test("restored actions still require the complete check verdict; only owner sign-off items wait", () => {
  const bash = findExecutable("bash");
  if (!bash) throw new Error("This test needs Bash on PATH");
  const script = stepScript("full-check", "check");
  const signOff = { ok: false, stage: "review", summary: "spec/a.md: 1 item(s) to reconcile, then run `pnpm accept`", detail: "" };
  const unformalized = { ...signOff, detail: "    story has no rules" };
  const proof = { ok: false, stage: "proof", summary: "spec/a.md: 1 obligation failed", detail: "" };
  for (const [profile, expectedArgs] of [["normal", "run --silent check --frozen --json"], ["nightly", "run --silent check --frozen --json --nightly"]] as const) {
    const check = (results: readonly object[] | undefined) => spawnProcessSync([bash, "--noprofile", "--norc", "-e", "-c", `
date() { printf '10\n'; }
timeout() { shift 2; "$@"; }
pnpm() { [[ "$*" == "${expectedArgs}" ]] || return 99; printf '%s\n' "$VERDICT"; return 1; }
${script}
`], { env: { PATH: process.env.PATH ?? "", FORMAL_DEADLINE: "60", PROFILE: profile, VERDICT: results ? JSON.stringify({ ok: false, results }) : "" } });
    for (const [results, exitCode] of [[undefined, 1], [[proof, signOff], 1], [[unformalized], 1], [[signOff], 0]] as const) {
      const result = check(results);
      expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(exitCode);
    }
  }
});

test("formal-shard publishes complete receipts after a precompute timeout and rejects other failures", () => {
  const bash = findExecutable("bash");
  if (!bash) throw new Error("This test needs Bash on PATH");
  const identity = spawnProcessSync(["git", "rev-parse", "--absolute-git-dir", "HEAD"]);
  expect(identity.exitCode, identity.stderr.toString()).toBe(0);
  const [gitDir, source] = identity.stdout.toString().trim().split("\n");
  if (!gitDir || !source) throw new Error("Missing checkout identity");
  const dir = mkdtempSync(join(tmpdir(), "vibespec-peer-"));
  try {
    const cache = join(dir, ".spec-cache", "formal");
    const scripts = join(dir, "packages/scripts");
    const artifact = join(dir, "formal-shard");
    mkdirSync(scripts, { recursive: true });
    copyFileSync(new URL("./formal-shard-artifacts.py", import.meta.url), join(scripts, "formal-shard-artifacts.py"));
    const receipt = `action-${"a".repeat(24)}.json.gz`;
    const shared = `action-${"b".repeat(24)}.json.gz`;
    writeFileSync(join(scripts, "precompute-formal-shard.ts"), `
      import { writeFileSync } from "node:fs";
      import { gzipSync } from "node:zlib";
      if (process.argv.includes("--list")) {
        console.log(JSON.stringify({ index: 2, count: 4, modules: ["finished", "unfinished"] }));
      } else {
        writeFileSync(".spec-cache/formal/${receipt}", gzipSync(JSON.stringify({ completed: true })));
        writeFileSync(".spec-cache/formal/${receipt}.tmp", "incomplete receipt");
        writeFileSync(".spec-cache/formal/${shared}", gzipSync(JSON.stringify({ at: "peer", completed: true })));
        process.exit(Number(process.env.PRECOMPUTE_EXIT));
      }
    `);
    const env = {
      ...process.env, GIT_DIR: gitDir, GITHUB_SHA: source,
      GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1", RUNNER_TEMP: dir, SEEDED: "", SHARD: "2",
    };
    const script = stepScript("formal-shard", "shard-bundle");
    const precompute = (exitCode: string) => spawnProcessSync([
      bash, "--noprofile", "--norc", "-e", "-o", "pipefail", "-c",
      `timeout() { shift 2; "$@"; }\n${script}`,
    ], { cwd: dir, env: { ...env, PRECOMPUTE_EXIT: exitCode } });

    mkdirSync(cache, { recursive: true });
    const timeout = precompute("124");
    expect(timeout.exitCode, timeout.stderr.toString()).toBe(0);
    expect(timeout.stdout.toString()).toContain("Publishing completed receipts");
    const completed = readFileSync(join(cache, receipt));
    rmSync(cache, { recursive: true });
    mkdirSync(cache);
    const local = gzipSync(JSON.stringify({ at: "local", completed: true }));
    writeFileSync(join(cache, shared), local);
    const restore = () => spawnProcessSync(["python3", "packages/scripts/formal-shard-artifacts.py", "--shard", "2", "4", "restore", artifact], { cwd: dir, env });
    // Even a duplicate which will not be imported has to match the peer manifest.
    const peerFile = join(artifact, "raw", shared);
    const peer = readFileSync(peerFile);
    writeFileSync(peerFile, "corrupt");
    expect(restore().exitCode).not.toBe(0);
    expect(readdirSync(cache)).toEqual([shared]);
    writeFileSync(peerFile, peer);
    const restored = restore();
    expect(restored.exitCode, restored.stderr.toString()).toBe(0);
    expect(readdirSync(cache).sort()).toEqual([receipt, shared]);
    expect(readFileSync(join(cache, shared))).toEqual(local);
    expect(readFileSync(join(cache, receipt))).toEqual(completed);

    rmSync(artifact, { recursive: true });
    const failed = precompute("1");
    expect(failed.exitCode).toBe(1);
    expect(readdirSync(dir)).not.toContain("formal-shard");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every external GitHub Action in workflows and composite actions is pinned by 40-char commit SHA", () => {
  const root = new URL("../../.github/", import.meta.url);
  const files: string[] = [];
  const walk = (dir: URL) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = new URL(`${entry.name}${entry.isDirectory() ? "/" : ""}`, dir);
      if (entry.isDirectory()) walk(child);
      else if (entry.name.endsWith(".yml") || entry.name.endsWith(".yaml")) files.push(child.pathname);
    }
  };
  walk(root);
  expect(files.length).toBeGreaterThan(0);

  const unpinned: string[] = [];
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    for (const match of content.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)) {
      const ref = match[1]!.replace(/^['"]|['"]$/g, "");
      if (ref.startsWith("./")) continue;
      if (!/@[0-9a-f]{40}$/.test(ref)) {
        unpinned.push(`${file}: ${ref}`);
      }
    }
  }
  expect(unpinned).toEqual([]);
});

test("turbo.json typecheck inputs cover tsconfig.json and Alchemy dependencies, and quint.yml saves cache only on push or schedule", () => {
  const tsconfig = JSON.parse(readFileSync(new URL("../../tsconfig.json", import.meta.url), "utf8")) as { include: string[] };
  const turbo = JSON.parse(readFileSync(new URL("../../turbo.json", import.meta.url), "utf8")) as {
    tasks: Record<string, { inputs?: string[]; outputs?: string[] }>;
  };

  const rootTask = turbo.tasks["//#typecheck:root"];
  expect(rootTask?.outputs).toContain(".cache/typecheck/root.tsbuildinfo");
  for (const pattern of tsconfig.include) {
    expect(rootTask?.inputs, `turbo.json //#typecheck:root missing tsconfig include: ${pattern}`).toContain(pattern);
  }

  const alchemyTask = turbo.tasks["//#typecheck:alchemy"];
  expect(alchemyTask?.outputs).toContain(".cache/typecheck/alchemy.tsbuildinfo");
  for (const dep of ["apps/site/deploy/router.ts", "apps/site/deploy/smoke.ts", "packages/platform/src/apps.ts", "packages/core/src/**", "packages/notify/src/reference.ts"]) {
    expect(alchemyTask?.inputs, `turbo.json //#typecheck:alchemy missing dependency: ${dep}`).toContain(dep);
  }

  const quintWorkflow = parseDocument(readFileSync(new URL("../../.github/workflows/quint.yml", import.meta.url), "utf8"));
  const quintSteps = quintWorkflow.getIn(["jobs", "model-check", "steps"], true);
  if (!isSeq(quintSteps)) throw new Error("Missing quint.yml model-check steps");
  const saveStep = quintSteps.items.filter(isMap).find(s => s.get("name") === "Save per-model Quint result cache");
  const saveIf = String(saveStep?.get("if") ?? "");
  expect(saveIf).toContain("github.event_name == 'push'");
  expect(saveIf).toContain("github.event_name == 'schedule'");
});
