import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { importClosure, simBlockHash, simBlockInputs } from "../block-hash.ts";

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
      for (const [block, started] of [
        ["network", "packages/sim/block-hash.ts"],
        ["network", "packages/sim/synthetic/validate.ts"],
        ["network", "packages/sim/synthetic/generate.ts"],
        ["network", "packages/sim/src/cli.ts"],
        ["clef", "packages/sim/clef-fit.ts"],
      ] as const) {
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

  test("import closure follows a template-literal dynamic import", () => {
    const tree = mkdtempSync(join(tmpdir(), "ci-hash-"));
    try {
      mkdirSync(join(tree, "src"), { recursive: true });
      writeFileSync(join(tree, "src/entry.ts"), "export const load = () => import(`./dep.ts`);\n");
      writeFileSync(join(tree, "src/dep.ts"), "export const dep = 1;\n");
      expect(importClosure(["src/entry.ts"], tree).has("src/dep.ts")).toBe(true);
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
