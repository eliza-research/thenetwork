import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { relayClefKey } from "../../engine/src/relayClef.ts";

function runNode(args: string[], cwd: string, env: Record<string, string | undefined>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("relay-eval fit writes no weights from an incomplete tuning set, and fits a complete one", async () => {
  const root = join(import.meta.dirname, "../../..");
  const fixture = mkdtempSync(join(tmpdir(), "relay-eval-test-"));
  let loopbackRequests = 0;
  const server = createServer((_req, res) => {
    loopbackRequests++;
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: false, errors: [{ message: "simulated loopback outage" }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const scripts = join(fixture, "packages/sim/evals");
    const relay = join(scripts, "relay");
    const network = join(scripts, "network");
    mkdirSync(relay, { recursive: true });
    mkdirSync(network, { recursive: true });
    writeFileSync(join(fixture, "package.json"), '{"type":"module"}\n');
    symlinkSync(join(root, "node_modules"), join(fixture, "node_modules"), "dir");
    for (const pkg of ["core", "engine"]) {
      symlinkSync(join(root, "packages", pkg), join(fixture, "packages", pkg), "dir");
    }
    copyFileSync(join(import.meta.dirname, "relay-eval.ts"), join(scripts, "relay-eval.ts"));
    copyFileSync(join(import.meta.dirname, "relay-clef-lib.ts"), join(scripts, "relay-clef-lib.ts"));
    const tuningFiles = ["relay.jsonl", "relay-paraphrases.jsonl", "relay-heldout-1.jsonl"];
    for (const f of [...tuningFiles, "relay-heldout-2.jsonl"]) {
      copyFileSync(join(import.meta.dirname, "relay", f), join(relay, f));
    }
    copyFileSync(join(import.meta.dirname, "network", "benign-adult.txt"), join(network, "benign-adult.txt"));

    const tuningKeys = new Set<string>();
    for (const f of tuningFiles) {
      for (const line of readFileSync(join(relay, f), "utf8").trim().split("\n")) {
        tuningKeys.add(relayClefKey("clef-flash", (JSON.parse(line) as { text: string }).text.trim()));
      }
    }
    const cacheLines = readFileSync(join(import.meta.dirname, "relay", "clef-answers.jsonl"), "utf8").trim().split("\n");
    const tuningLines = cacheLines.filter(l => tuningKeys.has((JSON.parse(l) as { key: string }).key));
    expect(tuningLines.length).toBe(tuningKeys.size);

    const run = (cache: string, out: string) => runNode(
      ["--import", "tsx", "packages/sim/evals/relay-eval.ts", "fit", "--live", "--cache", cache, "--out", out,
        "--timeout-ms", "5000", "--concurrency", "16", "--budget-usd", "10"],
      fixture,
      {
        PATH: process.env.PATH,
        PLATFORM_ENV: "dev",
        CLOUDFLARE_AI_BASE_URL: baseUrl,
        CLOUDFLARE_AI_TOKEN: "fake-token",
        CLOUDFLARE_ACCOUNT_ID: "fake-account",
      },
    );

    const partialCache = join(fixture, "partial-cache.jsonl");
    writeFileSync(partialCache, `${tuningLines.slice(0, 150).join("\n")}\n`);
    const refusedOut = join(fixture, "refused-weights.json");
    const refused = await run(partialCache, refusedOut);
    expect(loopbackRequests).toBeGreaterThan(0);
    expect(refused.status, `${refused.stdout}\n${refused.stderr}`).toBe(1);
    expect(`${refused.stdout}\n${refused.stderr}`).toContain("nothing written");
    expect(existsSync(refusedOut)).toBe(false);

    const requestsAfterRefusal = loopbackRequests;
    const completeCache = join(fixture, "complete-cache.jsonl");
    writeFileSync(completeCache, `${cacheLines.join("\n")}\n`);
    const fittedOut = join(fixture, "fitted-weights.json");
    const fitted = await run(completeCache, fittedOut);
    expect(loopbackRequests).toBe(requestsAfterRefusal);
    expect(fitted.status, `${fitted.stdout}\n${fitted.stderr}`).toBe(0);
    const weights = JSON.parse(readFileSync(fittedOut, "utf8")) as { provenance: { rows: number } };
    expect(weights.provenance.rows).toBe(tuningKeys.size);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(fixture, { recursive: true, force: true });
  }
}, 60_000);
