import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { importClosure } from "./ci-hash.ts";

describe("ci-hash exports conditions", () => {
  test("a node condition written before default is the file the closure follows", () => {
    const tree = mkdtempSync(join(tmpdir(), "ci-hash-condition-"));
    try {
      const write = (rel: string, text: string) => {
        mkdirSync(dirname(join(tree, rel)), { recursive: true });
        writeFileSync(join(tree, rel), text);
      };
      // Vitest resolves with the node/module conditions (vitest.config.ts),
      // and condition objects resolve in written order: importing "thing"
      // loads src/node.ts, never the default browser target.
      write("packages/thing/package.json", JSON.stringify({
        name: "thing",
        exports: { ".": { types: "./src/node.d.ts", node: "./src/node.ts", default: "./src/browser.ts" } },
      }));
      write("packages/thing/src/node.ts", "export const real = 1;\n");
      write("packages/thing/src/browser.ts", "export const decoy = 1;\n");
      write("entry.ts", 'import { real } from "thing";\nvoid real;\n');
      const closure = importClosure(["entry.ts"], tree);
      expect(closure.has(join("packages", "thing", "src", "node.ts"))).toBe(true);
      expect(closure.has(join("packages", "thing", "src", "browser.ts"))).toBe(false);
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  });
});
