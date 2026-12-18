import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { importClosure } from "../block-hash.ts";

describe("import closure freshness", () => {
  test("a file whose imports changed is read again, not served from a stale cache", () => {
    const tree = mkdtempSync(join(tmpdir(), "block-hash-"));
    try {
      const write = (rel: string, text: string) => {
        mkdirSync(dirname(join(tree, rel)), { recursive: true });
        writeFileSync(join(tree, rel), text);
      };
      write("src/a.ts", 'export * from "./b.ts";\n');
      write("src/b.ts", "export const b = 1;\n");
      write("src/c.ts", "export const c = 1;\n");
      expect(importClosure(["src/a.ts"], tree)).toContain("src/b.ts");

      write("src/a.ts", 'export * from "./c.ts";\n');
      const after = importClosure(["src/a.ts"], tree);
      expect(after).toContain("src/c.ts");
      expect(after).not.toContain("src/b.ts");
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  });
});
