import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { importClosure } from "./ci-hash.ts";

// Valid spellings with no whitespace around `from`, a dynamic import carrying
// options, and a static template-literal dynamic import all name a real
// dependency. The closure must follow them, or a change to the imported file
// neither rehashes the sim block nor selects the browser tests that reach it.
describe("ci-hash import closure spellings", () => {
  test("follows no-space from, dynamic-import options and static template imports", () => {
    const tree = mkdtempSync(join(tmpdir(), "ci-hash-forms-"));
    try {
      const write = (rel: string, text: string) => {
        mkdirSync(dirname(join(tree, rel)), { recursive: true });
        writeFileSync(join(tree, rel), text);
      };
      write("a.ts", [
        'import{b}from"./b.ts";',
        'export*from"./c.ts";',
        'import d from"./d.ts";',
        'const e = import("./e.ts", { with: { type: "json" } });',
        "const f = import(`./f.ts`);",
        'import "./g.ts";',
        "export const all = [b, d, e, f];",
        "",
      ].join("\n"));
      for (const name of ["b", "c", "d", "e", "f", "g"]) write(`${name}.ts`, "export default 1;\n");
      const closure = importClosure(["a.ts"], tree);
      for (const name of ["b", "c", "d", "e", "f", "g"]) {
        expect(closure.has(`${name}.ts`), name).toBe(true);
      }
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  });
});
