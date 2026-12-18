import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { importClosure, simBlockHash, simBlockInputs } from "./ci-hash.ts";
import { isScalar, parseDocument, visit } from "yaml";
import tsconfig from "../../tsconfig.json" with { type: "json" };
import turbo from "../../turbo.json" with { type: "json" };

test("external GitHub Actions are pinned to a commit SHA", () => {
  const root = join(import.meta.dirname, "../../.github");
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(file => /\.ya?ml$/.test(file));
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const document = parseDocument(readFileSync(join(root, file), "utf8"));
    expect(document.errors, file).toEqual([]);
    visit(document, {
      Pair(_, { key, value }) {
        if (!isScalar(key) || key.value !== "uses") return;
        const ref = isScalar(value) ? value.value : undefined;
        expect(ref, file).toMatch(/^(?:\.\/|.+@[0-9a-f]{40}$)/);
      },
    });
  }
});

test("Turbo tracks typecheck inputs and outputs for the root and Alchemy", () => {
  const root = turbo.tasks["//#typecheck:root"];
  expect(root.outputs).toContain(".cache/typecheck/root.tsbuildinfo");
  expect(root.inputs).toEqual(expect.arrayContaining(tsconfig.include));

  const alchemy = turbo.tasks["//#typecheck:alchemy"];
  expect(alchemy.outputs).toContain(".cache/typecheck/alchemy.tsbuildinfo");
  expect(alchemy.inputs).toEqual(expect.arrayContaining([
    "apps/site/deploy/router.ts",
    "apps/site/deploy/smoke.ts",
    "packages/platform/src/apps.ts",
    "packages/core/src/**",
    "packages/notify/src/reference.ts",
  ]));
});

describe("Simulation cache", () => {
  test("block hashes are deterministic and change with their inputs", () => {
    const net1 = simBlockHash("network");
    const net2 = simBlockHash("network");
    const match = simBlockHash("matching");
    expect(net1).toMatch(/^[0-9a-f]{24}$/);
    expect(net1).toBe(net2);
    expect(match).toMatch(/^[0-9a-f]{24}$/);
    expect(match).not.toBe(net1);
    expect(simBlockInputs("age-liar")).toContain("packages/sim/src/ageLiar.ts");
    expect(() => simBlockHash("no-such-block")).toThrow("packages/sim/blocks/no-such-block.ts");

    const tree = mkdtempSync(join(tmpdir(), "ci-hash-"));
    try {
      const write = (rel: string, text: string) => {
        mkdirSync(dirname(join(tree, rel)), { recursive: true });
        writeFileSync(join(tree, rel), text);
      };
      for (const [block, started] of [["network", "packages/sim/synthetic/validate.ts"], ["network", "packages/sim/synthetic/generate.ts"], ["network", "packages/sim/src/cli.ts"], ["clef", "packages/sim/clef-fit.ts"]] as const) {
        write(`packages/sim/blocks/${block}.ts`, "");
        write(started, "a");
        const before = simBlockHash(block, tree);
        write(started, "b");
        expect([block, started, simBlockHash(block, tree)]).not.toEqual([block, started, before]);
      }
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  });

  test("import closure follows package exports subpaths", () => {
    const landing = importClosure(["packages/ui/src/brand/landing.ts"]);
    expect(landing.has("packages/design-system/src/brands.ts")).toBe(true);
    const journeys = importClosure(["packages/sim/blocks/journeys.ts"]);
    expect(journeys.has("packages/design-system/src/brands.ts")).toBe(true);
    const map = importClosure(["apps/observatory/web/map.ts"]);
    expect(map.has("packages/network/src/geo.ts")).toBe(true);
  });
});
