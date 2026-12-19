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

  test("import closure follows tsx directory entries and jsx/mjs spellings", () => {
    const tree = mkdtempSync(join(tmpdir(), "ci-hash-"));
    try {
      const write = (rel: string, text: string) => {
        mkdirSync(dirname(join(tree, rel)), { recursive: true });
        writeFileSync(join(tree, rel), text);
      };
      write("entry.ts", 'import "./panel";\nimport "./widget";\nimport "./util.mjs";\n');
      write("panel/index.tsx", "export const panel = 1;\n");
      write("widget.jsx", "export const widget = 1;\n");
      write("util.mts", "export const util = 1;\n");
      const closure = importClosure(["entry.ts"], tree);
      expect(closure.has("panel/index.tsx")).toBe(true);
      expect(closure.has("widget.jsx")).toBe(true);
      expect(closure.has("util.mts")).toBe(true);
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
