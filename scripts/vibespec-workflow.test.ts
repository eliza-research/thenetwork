import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { isMap, isSeq, parseDocument } from "yaml";
import { findExecutable, spawnProcessSync } from "../packages/core/src/runtime/process.ts";

const workflow = parseDocument(readFileSync(new URL("../.github/workflows/vibespec.yml", import.meta.url), "utf8"));

function runStep(id: string, env: Record<string, string>): string {
  const steps = workflow.getIn(["jobs", "full-check", "steps"], true);
  if (!isSeq(steps)) throw new Error("Missing full-check workflow steps");
  const step = steps.items.filter(isMap).find(item => item.get("id") === id);
  const script = step?.get("run");
  if (typeof script !== "string") throw new Error(`Missing workflow script for ${id}`);

  const bash = findExecutable("bash");
  if (!bash) throw new Error("This test needs Bash on PATH");
  const dir = mkdtempSync(join(tmpdir(), "vibespec-workflow-"));
  try {
    const output = join(dir, "output");
    writeFileSync(output, "");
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
