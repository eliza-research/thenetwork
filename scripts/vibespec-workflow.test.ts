import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { isMap, isSeq, parseDocument } from "yaml";
import { findExecutable, spawnProcessSync } from "../packages/core/src/runtime/process.ts";

const workflow = parseDocument(readFileSync(new URL("../.github/workflows/vibespec.yml", import.meta.url), "utf8"));

function jobSteps(job: string) {
  const steps = workflow.getIn(["jobs", job, "steps"], true);
  if (!isSeq(steps)) throw new Error(`Missing ${job} workflow steps`);
  return steps.items.filter(isMap);
}

function stepScript(job: string, id: string): string {
  const step = jobSteps(job).find(item => item.get("id") === id);
  const script = step?.get("run");
  if (typeof script !== "string") throw new Error(`Missing workflow script for ${id}`);
  return script;
}

function runStep(id: string, env: Record<string, string>, fixture?: { before: string; after: string }): string {
  const bash = findExecutable("bash");
  if (!bash) throw new Error("This test needs Bash on PATH");
  const dir = mkdtempSync(join(tmpdir(), "vibespec-workflow-"));
  try {
    const output = join(dir, "output");
    writeFileSync(output, "");
    const script = [fixture?.before, stepScript("full-check", id), fixture?.after].join("\n");
    const result = spawnProcessSync([bash, "--noprofile", "--norc", "-e", "-c", script], {
      env: { ...env, GITHUB_OUTPUT: output },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return readFileSync(output, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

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
  const preparations = steps.filter(step => step.get("run") === "pnpm eliza");
  expect(preparations).toHaveLength(1);
  const preparation = preparations[0]!;
  const prepareIndex = steps.indexOf(preparation);
  expect(installIndex).toBeGreaterThanOrEqual(0);
  expect(prepareIndex).toBeGreaterThan(installIndex);
  expect(prepareIndex).toBeLessThan(deadlineIndex);
  expect(preparation.has("if")).toBe(false);
  for (const job of ["generation", "browser"]) {
    expect(jobSteps(job).some(step => step.get("run") === "pnpm eliza")).toBe(false);
  }
});

test.each(["scheduled", "normal"] as const)("the %s job leaves time for Eliza preparation, verification, and cleanup", profile => {
  const steps = jobSteps("full-check");
  const prepareMinutes = steps.find(step => step.get("run") === "pnpm eliza")?.get("timeout-minutes");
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

test.each([
  { status: "queued", receiptAt: 200, waited: 0, received: false },
  { status: "queued", receiptAt: 0, waited: 0, received: true },
  { status: "in_progress", receiptAt: 175, waited: 175, received: true },
  { status: "in_progress", receiptAt: 200, waited: 180, received: false },
  { status: "completed", receiptAt: 200, waited: 0, received: false },
])("a $status generation job with a receipt at $receiptAt s gives control back after $waited s", ({
  status, receiptAt, waited, received,
}) => {
  const outputs = runStep("peer", {
    GITHUB_REPOSITORY: "eliza-research/thenetwork",
    GITHUB_RUN_ID: "46513625382",
    GITHUB_RUN_ATTEMPT: "1",
    ARTIFACT: "cold-formal-actions-1",
    PEER_STATUS: status,
    RECEIPT_AT: String(receiptAt),
  }, {
    before: `
elapsed=0
date() { printf '%s\\n' "$elapsed"; }
sleep() { elapsed=$(( elapsed + $1 )); }
timeout() { shift; "$@"; }
gh() {
  case "$*" in
    *"/artifacts "*) if (( elapsed >= RECEIPT_AT )); then printf '42\\n'; fi ;;
    *"/jobs "*)
      case "$4" in
        *" | .conclusion") if [[ "$PEER_STATUS" == completed ]]; then printf 'success\\n'; fi ;;
        *" | .status") printf '%s\\n' "$PEER_STATUS" ;;
      esac
      ;;
  esac
}
`,
    after: `printf 'waited=%s\\n' "$elapsed" >> "$GITHUB_OUTPUT"`,
  });
  expect(outputValue(outputs, "waited")).toBe(String(waited));
  expect(outputs.split("\n").includes("ready=true")).toBe(received);
});

test("generation publishes complete receipts after a precompute timeout and rejects other failures", () => {
  const bash = findExecutable("bash");
  if (!bash) throw new Error("This test needs Bash on PATH");
  const identity = spawnProcessSync(["git", "rev-parse", "--absolute-git-dir", "HEAD"]);
  expect(identity.exitCode, identity.stderr.toString()).toBe(0);
  const [gitDir, source] = identity.stdout.toString().trim().split("\n");
  if (!gitDir || !source) throw new Error("Missing checkout identity");
  const dir = mkdtempSync(join(tmpdir(), "vibespec-peer-"));
  try {
    const cache = join(dir, ".spec-cache", "formal");
    const scripts = join(dir, "scripts");
    const artifact = join(dir, "formal-shard");
    mkdirSync(scripts);
    copyFileSync(new URL("./formal-shard-artifacts.py", import.meta.url), join(scripts, "formal-shard-artifacts.py"));
    const receipt = `action-${"a".repeat(24)}.json.gz`;
    writeFileSync(join(scripts, "precompute-formal-shard.ts"), `
      import { writeFileSync } from "node:fs";
      import { gzipSync } from "node:zlib";
      if (process.argv.includes("--list")) {
        console.log(JSON.stringify({ index: 2, count: 2, modules: ["finished", "unfinished"] }));
      } else {
        writeFileSync(".spec-cache/formal/${receipt}", gzipSync(JSON.stringify({ completed: true })));
        writeFileSync(".spec-cache/formal/${receipt}.tmp", "incomplete receipt");
        process.exit(Number(process.env.PRECOMPUTE_EXIT));
      }
    `);
    const env = {
      ...process.env, GIT_DIR: gitDir, GITHUB_SHA: source,
      GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1", RUNNER_TEMP: dir, SEEDED: "",
    };
    const script = stepScript("generation", "peer-bundle");
    const precompute = (exitCode: string) => spawnProcessSync([
      bash, "--noprofile", "--norc", "-e", "-o", "pipefail", "-c",
      `timeout() { shift 2; "$@"; }\n${script}`,
    ], { cwd: dir, env: { ...env, PRECOMPUTE_EXIT: exitCode } });

    mkdirSync(cache, { recursive: true });
    const timeout = precompute("124");
    expect(timeout.exitCode, timeout.stderr.toString()).toBe(0);
    expect(timeout.stdout.toString()).toContain("Publishing completed formal receipts");
    const completed = readFileSync(join(cache, receipt));
    rmSync(cache, { recursive: true });
    const restore = spawnProcessSync(["python3", "scripts/formal-shard-artifacts.py", "restore", artifact], { cwd: dir, env });
    expect(restore.exitCode, restore.stderr.toString()).toBe(0);
    expect(readdirSync(cache)).toEqual([receipt]);
    expect(readFileSync(join(cache, receipt))).toEqual(completed);

    rmSync(artifact, { recursive: true });
    const failed = precompute("1");
    expect(failed.exitCode).toBe(1);
    expect(readdirSync(dir)).not.toContain("formal-shard");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
