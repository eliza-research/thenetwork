import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { allQuintShardHashes, importClosure, simBlockHash, simBlockInputs } from "./ci-hash.ts";
import { plan } from "./ci-plan.ts";
import { assignShards, fileWeight, isBrowserTestFile, needsIsolation, parseArgs, parseVitestListOutput } from "./vitest-shard.ts";

describe("CI performance tooling", () => {
  test("vitest-shard partitions node and browser files cleanly and balances LPT load", () => {
    const sample = [
      "packages/core/test/foundation.test.ts",
      "packages/network/test/opp-detail-messages.integration.test.ts",
      "packages/network/test/probe-offered-slots.integration.test.ts",
      "packages/network/test/probe-offered-slots-2.integration.test.ts",
      "packages/network/test/review-judge.integration.test.ts",
      "packages/network/test/line-routing.integration.test.ts",
      "packages/platform/test/db.test.ts",
      "tests/e2e/browser-agent-dating.e2e.test.ts",
      "tests/qa/matching-lanes-stories.qa.test.ts",
    ];
    const browser = sample.filter(isBrowserTestFile);
    const node = sample.filter((f) => !isBrowserTestFile(f));
    expect(browser).toEqual([
      "tests/e2e/browser-agent-dating.e2e.test.ts",
      "tests/qa/matching-lanes-stories.qa.test.ts",
    ]);
    expect(node.length + browser.length).toBe(sample.length);

    const shards = assignShards(node.map((file) => ({ file, weight: fileWeight(file) })), 3);
    expect(shards).toHaveLength(3);
    expect(shards.flat().sort()).toEqual([...node].sort());
    const loads = shards.map((s) => s.reduce((sum, f) => sum + fileWeight(f), 0));
    expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(70);

    const parsed = parseVitestListOutput(
      "[integration] packages/core/test/foundation.test.ts\n[e2e] tests/e2e/home-help-page.e2e.test.ts\n[qa] tests/qa/matching-lanes-stories.qa.test.ts\n",
    );
    expect(parsed).toEqual([
      "packages/core/test/foundation.test.ts",
      "tests/e2e/home-help-page.e2e.test.ts",
      "tests/qa/matching-lanes-stories.qa.test.ts",
    ]);
    expect(parsed.filter(isBrowserTestFile)).toEqual([
      "tests/e2e/home-help-page.e2e.test.ts",
      "tests/qa/matching-lanes-stories.qa.test.ts",
    ]);
    expect(needsIsolation("apps/observatory/test/level-check-reset.test.tsx")).toBe(true);
    expect(needsIsolation("scripts/ci-perf-tooling.test.ts")).toBe(false);
    expect(needsIsolation("packages/corporation/test/corporation.test.ts")).toBe(true);
    expect(needsIsolation("test/twins/contract.test.ts")).toBe(true);
    expect(needsIsolation("scripts/live-test/live-test.test.ts")).toBe(true);
    expect(needsIsolation("deploy/smoke.test.ts")).toBe(true);
  });

  test("ci-plan selects balanced node and browser shards across triggers", () => {
    const sched = plan({ event: "schedule", ref: "refs/heads/develop", baseRef: "", draft: false });
    expect(sched.integration).toBe("all");
    expect(sched.shardSpecs.map((s) => s.label)).toEqual(["node 1/3", "node 2/3", "node 3/3", "browser 1/1"]);
    expect(sched.sims).toBe(true);
    expect(sched.matching).toBe(true);

    const pushDev = plan(
      { event: "push", ref: "refs/heads/develop", baseRef: "", draft: false, before: "abc1234567890" },
      () => ["packages/core/test/foundation.test.ts"],
      () => new Set(),
    );
    expect(pushDev.integration).toBe("changed");
    expect(pushDev.since).toBe("abc1234567890");
    expect(pushDev.shardSpecs).toEqual([{ label: "node 1/1", kind: "node", shard: 1, total: 1 }]);
    expect(pushDev.sims).toBe(true);
    expect(pushDev.matching).toBe(true);

    const docPr = plan(
      { event: "pull_request", ref: "refs/pull/1/merge", baseRef: "develop", draft: false },
      () => ["docs/results/report.md"],
    );
    expect(docPr.fast).toBe(false);
    expect(docPr.integration).toBe("none");

    const nodeTestPr = plan(
      { event: "pull_request", ref: "refs/pull/2/merge", baseRef: "develop", draft: false },
      () => ["packages/core/test/foundation.test.ts"],
      () => new Set(),
    );
    expect(nodeTestPr.integration).toBe("changed");
    expect(nodeTestPr.shardSpecs).toEqual([{ label: "node 1/1", kind: "node", shard: 1, total: 1 }]);

    const browserTestPr = plan(
      { event: "pull_request", ref: "refs/pull/3/merge", baseRef: "develop", draft: false },
      () => ["tests/e2e/home-help-page.e2e.test.ts"],
      () => new Set(["tests/e2e/home-help-page.e2e.test.ts"]),
    );
    expect(browserTestPr.shardSpecs).toEqual([{ label: "browser 1/1", kind: "browser", shard: 1, total: 1 }]);

    const wideCorePr = plan(
      { event: "pull_request", ref: "refs/pull/4/merge", baseRef: "develop", draft: false },
      () => ["packages/core/src/time.ts"],
      () => new Set(["packages/core/src/time.ts"]),
    );
    expect(wideCorePr.shardSpecs.map((s) => s.label)).toEqual(["node 1/2", "node 2/2", "browser 1/1"]);
  });

  test("ci-hash produces deterministic 24-char hex hashes for sim blocks and quint shards", () => {
    const net1 = simBlockHash("network");
    const net2 = simBlockHash("network");
    const match = simBlockHash("matching");
    expect(net1).toMatch(/^[0-9a-f]{24}$/);
    expect(net1).toBe(net2);
    expect(match).toMatch(/^[0-9a-f]{24}$/);
    expect(match).not.toBe(net1);
    expect(simBlockInputs("age-liar")).toContain("packages/sim/src/apps/corp/ageLiar.ts");
    expect(() => simBlockHash("no-such-block")).toThrow("scripts/sim/no-such-block.ts");

    const tree = mkdtempSync(join(tmpdir(), "ci-hash-"));
    try {
      const write = (rel: string, text: string) => {
        mkdirSync(dirname(join(tree, rel)), { recursive: true });
        writeFileSync(join(tree, rel), text);
      };
      for (const [block, started] of [["network", "scripts/synthetic/validate.ts"], ["network", "scripts/synthetic/generate.ts"], ["network", "packages/sim/src/cli.ts"], ["clef", "scripts/clef-fit.ts"]] as const) {
        write(`scripts/sim/${block}.ts`, "");
        write(started, "a");
        const before = simBlockHash(block, tree);
        write(started, "b");
        expect([block, started, simBlockHash(block, tree)]).not.toEqual([block, started, before]);
      }
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }

    const quint = allQuintShardHashes();
    expect(Object.keys(quint).sort()).toEqual(["candidate_pool", "oauth_mcp", "opportunity", "other"]);
    for (const hash of Object.values(quint)) {
      expect(hash).toMatch(/^[0-9a-f]{24}$/);
    }
    expect(new Set(Object.values(quint)).size).toBe(4);
  });

  test("ci-hash import closure follows package exports subpaths", () => {
    const landing = importClosure(["packages/ui/src/brand/landing.ts"]);
    expect(landing.has("packages/design-system/src/brands.ts")).toBe(true);
    const journeys = importClosure(["scripts/sim/journeys.ts"]);
    expect(journeys.has("packages/design-system/src/brands.ts")).toBe(true);
    const map = importClosure(["apps/observatory/web/map.ts"]);
    expect(map.has("packages/network/src/geo.ts")).toBe(true);
  });
});

describe("vitest-shard argument parsing", () => {
  test("the --flag=value spelling selects the same shard as --flag value", () => {
    expect(parseArgs(["--kind=browser", "--shard=1/2", "--max-workers=2"])).toEqual(
      parseArgs(["--kind", "browser", "--shard", "1/2", "--max-workers", "2"]),
    );
    expect(parseArgs(["--kind=browser", "--shard=1/2"]).kind).toBe("browser");
  });

  test("an unknown or typo'd flag is refused instead of running every shard", () => {
    expect(() => parseArgs(["--knd", "browser"])).toThrow("Unknown argument: --knd");
    expect(() => parseArgs(["--isolate=true"])).toThrow("Unknown argument: --isolate=true");
    expect(() => parseArgs(["--kind"])).toThrow("Missing value for --kind");
  });
});
