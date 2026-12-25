import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { importClosure } from "../block-hash.ts";

test("import closure follows template-literal dynamic imports and require()", () => {
  const tree = mkdtempSync(join(tmpdir(), "ci-hash-dyn-"));
  try {
    const write = (rel: string, text: string) => {
      mkdirSync(dirname(join(tree, rel)), { recursive: true });
      writeFileSync(join(tree, rel), text);
    };
    write("entry.ts", 'import "./a.ts"; const b = await import(`./b.ts`); const c = require("./c.ts");');
    write("a.ts", ""); write("b.ts", ""); write("c.ts", "");
    const closure = importClosure(["entry.ts"], tree);
    expect([...closure].sort()).toEqual(["a.ts", "b.ts", "c.ts", "entry.ts"]);
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
});
