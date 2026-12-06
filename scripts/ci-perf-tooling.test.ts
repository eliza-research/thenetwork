import { describe, expect, test } from "vitest";
import { allQuintShardHashes, simBlockHash } from "./ci-hash.ts";
import { plan } from "./ci-plan.ts";
import { join } from "node:path";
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
      "tests/qa/marketing-stories.qa.test.ts",
      "apps/marketing/test/gmail-draft.integration.test.ts",
    ];
    const browser = sample.filter(isBrowserTestFile);
    const node = sample.filter((f) => !isBrowserTestFile(f));
    expect(browser).toEqual([
      "tests/e2e/browser-agent-dating.e2e.test.ts",
      "tests/qa/marketing-stories.qa.test.ts",
      "apps/marketing/test/gmail-draft.integration.test.ts",
    ]);
    expect(node.length + browser.length).toBe(sample.length);

    const shards = assignShards(node.map((file) => ({ file, weight: fileWeight(file) })), 3);
    expect(shards).toHaveLength(3);
    expect(shards.flat().sort()).toEqual([...node].sort());
    const loads = shards.map((s) => s.reduce((sum, f) => sum + fileWeight(f), 0));
    expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(70);

    const parsed = parseVitestListOutput(
      "[integration] packages/core/test/foundation.test.ts\n[e2e] tests/e2e/home-help-page.e2e.test.ts\n[qa] tests/qa/marketing-stories.qa.test.ts\n",
    );
    expect(parsed).toEqual([
      "packages/core/test/foundation.test.ts",
      "tests/e2e/home-help-page.e2e.test.ts",
      "tests/qa/marketing-stories.qa.test.ts",
    ]);
    expect(parsed.filter(isBrowserTestFile)).toEqual([
      "tests/e2e/home-help-page.e2e.test.ts",
      "tests/qa/marketing-stories.qa.test.ts",
    ]);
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

  test("vitest-shard isolates every file that replaces globals, so a shared worker cannot leak them into the next file", () => {
    const root = join(import.meta.dirname, "..");
    const isolated = [
      "apps/observatory/test/graph-pointer-cancel.integration.test.ts",
      "apps/observatory/test/level-check-reset.test.tsx",
      "apps/observatory/test/held-photo-ui.test.tsx",
      "packages/mcp/test/oauth.test.ts",
      "deploy/router.test.ts",
    ];
    expect([...isolated, "packages/core/test/foundation.test.ts"].map((file) => [file, needsIsolation(join(root, file))])).toEqual([
      ...isolated.map((file) => [file, true]),
      ["packages/core/test/foundation.test.ts", false],
    ]);
  });

  test("ci-hash produces deterministic 24-char hex hashes for sim blocks and quint shards", () => {
    const net1 = simBlockHash("network");
    const net2 = simBlockHash("network");
    const match = simBlockHash("matching");
    expect(net1).toMatch(/^[0-9a-f]{24}$/);
    expect(net1).toBe(net2);
    expect(match).toMatch(/^[0-9a-f]{24}$/);
    expect(match).not.toBe(net1);

    const quint = allQuintShardHashes();
    expect(Object.keys(quint).sort()).toEqual(["candidate_pool", "oauth_mcp", "opportunity", "other"]);
    for (const hash of Object.values(quint)) {
      expect(hash).toMatch(/^[0-9a-f]{24}$/);
    }
    expect(new Set(Object.values(quint)).size).toBe(4);
  });
});
