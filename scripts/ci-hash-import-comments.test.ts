import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { importClosure } from "./ci-hash.ts";

// A comment between `import`, the clause, `from` and the specifier is ordinary
// TypeScript. The closure must still follow those imports, or a change to the
// imported file neither rehashes the sim block nor selects the browser tests
// that reach it.
describe("ci-hash import closure with comments", () => {
  test("follows imports and re-exports carrying comments", () => {
    const tree = mkdtempSync(join(tmpdir(), "ci-hash-comments-"));
    try {
      const write = (rel: string, text: string) => {
        mkdirSync(dirname(join(tree, rel)), { recursive: true });
        writeFileSync(join(tree, rel), text);
      };
      write("a.ts", [
        'import /* why */ b from "./b.ts";',
        'import c from /* why */ "./c.ts";',
        'import {\n  // why\n  d,\n} from "./d.ts";',
        'export { e as "e-name" } from "./e.ts";',
        'const f = import(/* why */ "./f.ts");',
        'import "./g.ts";',
        "export const all = [b, c, d, f];",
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
