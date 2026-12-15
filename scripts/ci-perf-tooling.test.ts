import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { allQuintShardHashes, importClosure, simBlockHash, simBlockInputs } from "./ci-hash.ts";
import { plan } from "./ci-plan.ts";
import { assignShards, fileWeight, isBrowserTestFile, needsIsolation, parseVitestListOutput } from "./vitest-shard.ts";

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

  test("ci-plan runs everything off develop, the changed tests on develop, and the packs only off develop", () => {
    const sched = plan({ event: "schedule", ref: "refs/heads/develop" });
    expect(sched.integration).toBe("all");
    expect(sched.shardSpecs.map((s) => s.label)).toEqual(["node 1/3", "node 2/3", "node 3/3", "browser 1/1"]);
    expect(sched.sims).toBe(true);
    expect(sched.packs).toBe(true);

    const mainPr = plan({ event: "pull_request", ref: "refs/pull/9/merge" }, () => ["docs/results/report.md"]);
    expect(mainPr.integration).toBe("all");
    expect(mainPr.packs).toBe(true);

    const pushMain = plan({ event: "push", ref: "refs/heads/main", before: "abc1234567890" }, () => ["docs/a.md"]);
    expect(pushMain.integration).toBe("all");
    expect(pushMain.packs).toBe(true);

    const pushDev = plan(
      { event: "push", ref: "refs/heads/develop", before: "abc1234567890" },
      () => ["packages/core/test/foundation.test.ts"],
      () => new Set(),
    );
    expect(pushDev.integration).toBe("changed");
    expect(pushDev.since).toBe("abc1234567890");
    expect(pushDev.shardSpecs).toEqual([{ label: "node 1/1", kind: "node", shard: 1, total: 1 }]);
    expect(pushDev.sims).toBe(true);
    expect(pushDev.packs).toBe(false);

    const docPush = plan({ event: "push", ref: "refs/heads/develop", before: "abc1234567890" }, () => ["docs/results/report.md"]);
    expect(docPush.fast).toBe(false);
    expect(docPush.integration).toBe("none");
    expect(docPush.sims).toBe(false);

    const browserTestPush = plan(
      { event: "push", ref: "refs/heads/develop", before: "abc1234567890" },
      () => ["tests/e2e/home-help-page.e2e.test.ts"],
      () => new Set(["tests/e2e/home-help-page.e2e.test.ts"]),
    );
    expect(browserTestPush.shardSpecs).toEqual([{ label: "browser 1/1", kind: "browser", shard: 1, total: 1 }]);

    const wideCorePush = plan(
      { event: "push", ref: "refs/heads/develop", before: "abc1234567890" },
      () => ["packages/core/src/time.ts"],
      () => new Set(["packages/core/src/time.ts"]),
    );
    expect(wideCorePush.shardSpecs.map((s) => s.label)).toEqual(["node 1/2", "node 2/2", "browser 1/1"]);

    const triggerPush = plan({ event: "push", ref: "refs/heads/develop", before: "abc1234567890" }, () => ["pnpm-lock.yaml"]);
    expect(triggerPush.integration).toBe("all");
    expect(triggerPush.packs).toBe(false);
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

  test("ci-hash import closure resolves overlapping exports patterns by specificity, not order", () => {
    const tree = mkdtempSync(join(tmpdir(), "ci-hash-exports-"));
    try {
      const write = (rel: string, text: string) => {
        mkdirSync(dirname(join(tree, rel)), { recursive: true });
        writeFileSync(join(tree, rel), text);
      };
      // The broad "./*" pattern is written first; Node still loads
      // "thing/special/foo" through the narrower "./special/*".
      write("packages/thing/package.json", JSON.stringify({
        name: "thing",
        exports: { "./*": "./src/*.ts", "./special/*": "./special/*.ts" },
      }));
      write("packages/thing/src/special/foo.ts", "export const decoy = 1;\n");
      write("packages/thing/special/foo.ts", "export const real = 1;\n");
      write("entry.ts", 'import { real } from "thing/special/foo";\nvoid real;\n');
      const closure = importClosure(["entry.ts"], tree);
      expect(closure.has("packages/thing/special/foo.ts")).toBe(true);
      expect(closure.has("packages/thing/src/special/foo.ts")).toBe(false);
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  });
});
