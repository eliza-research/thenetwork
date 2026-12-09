import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { relayClefKey } from "../packages/engine/src/relayClef.ts";

test("relay-eval fit writes no weights from an incomplete tuning set, and fits a complete one", () => {
  const root = join(import.meta.dirname, "..");
  const fixture = mkdtempSync(join(tmpdir(), "relay-eval-test-"));
  try {
    const scripts = join(fixture, "scripts");
    const relay = join(fixture, "evals", "relay");
    const network = join(fixture, "evals", "network");
    mkdirSync(scripts, { recursive: true });
    mkdirSync(relay, { recursive: true });
    mkdirSync(network, { recursive: true });
    writeFileSync(join(fixture, "package.json"), '{"type":"module"}\n');
    symlinkSync(join(root, "node_modules"), join(fixture, "node_modules"), "dir");
    symlinkSync(join(root, "packages"), join(fixture, "packages"), "dir");
    copyFileSync(join(root, "scripts", "relay-eval.ts"), join(scripts, "relay-eval.ts"));
    copyFileSync(join(root, "scripts", "relay-clef-lib.ts"), join(scripts, "relay-clef-lib.ts"));
    const tuningFiles = ["relay.jsonl", "relay-paraphrases.jsonl", "relay-heldout-1.jsonl"];
    for (const f of [...tuningFiles, "relay-heldout-2.jsonl", "clef-relay-weights.json"]) {
      copyFileSync(join(root, "evals", "relay", f), join(relay, f));
    }
    copyFileSync(join(root, "evals", "network", "benign-adult.txt"), join(network, "benign-adult.txt"));

    const tuningKeys = new Set<string>();
    for (const f of tuningFiles) {
      for (const line of readFileSync(join(relay, f), "utf8").trim().split("\n")) {
        tuningKeys.add(relayClefKey("clef-flash", (JSON.parse(line) as { text: string }).text.trim()));
      }
    }
    const cacheLines = readFileSync(join(root, "evals", "relay", "clef-answers.jsonl"), "utf8").trim().split("\n");
    const tuningLines = cacheLines.filter(l => tuningKeys.has((JSON.parse(l) as { key: string }).key));
    expect(tuningLines.length).toBe(tuningKeys.size);

    const run = (cache: string, out: string) => spawnSync(process.execPath,
      ["--import", "tsx", "scripts/relay-eval.ts", "fit", "--live", "--cache", cache, "--out", out,
        "--timeout-ms", "1", "--concurrency", "64", "--budget-usd", "10"],
      {
        cwd: fixture, encoding: "utf8", timeout: 90_000,
        env: { PATH: process.env.PATH, CLOUDFLARE_AI_TOKEN: "fake-token", CLOUDFLARE_ACCOUNT_ID: "fake-account" },
      });

    const partialCache = join(fixture, "partial-cache.jsonl");
    writeFileSync(partialCache, `${tuningLines.slice(0, 150).join("\n")}\n`);
    const refusedOut = join(fixture, "refused-weights.json");
    const refused = run(partialCache, refusedOut);
    expect(refused.status, `${refused.stdout}\n${refused.stderr}`).toBe(1);
    expect(`${refused.stdout}\n${refused.stderr}`).toContain("nothing written");
    expect(existsSync(refusedOut)).toBe(false);

    const completeCache = join(fixture, "complete-cache.jsonl");
    writeFileSync(completeCache, `${cacheLines.join("\n")}\n`);
    const fittedOut = join(fixture, "fitted-weights.json");
    const fitted = run(completeCache, fittedOut);
    expect(fitted.status, `${fitted.stdout}\n${fitted.stderr}`).toBe(0);
    const weights = JSON.parse(readFileSync(fittedOut, "utf8")) as { provenance: { rows: number } };
    expect(weights.provenance.rows).toBe(tuningKeys.size);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}, 180_000);
