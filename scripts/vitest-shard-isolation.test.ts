import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { needsIsolation } from "./vitest-shard.ts";

const dir = mkdtempSync(join(tmpdir(), "net49-shard-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let seq = 0;
function probe(source: string): boolean {
  const path = join(dir, `probe-${seq++}.test.ts`);
  writeFileSync(path, source);
  return needsIsolation(path);
}

describe("vitest shard isolation detection", () => {
  test("env and global mutations in any spelling need isolation", () => {
    const mutations = [
      "process.env.FOO = '1';",
      "process.env.foo = '1';",
      "process.env.FOO += '1';",
      "process.env.FOO ??= '1';",
      "process.env['FOO'] += '1';",
      "process.env = { FOO: '1' };",
      "Object.assign(process.env, { FOO: '1' });",
      "globalThis.answer = 42;",
      "globalThis.answer += 1;",
      "globalThis['answer'] ??= 42;",
      "delete globalThis.answer;",
      "delete process.env.FOO;",
    ];
    for (const source of mutations) expect(probe(source), source).toBe(true);
  });

  test("reads and comparisons do not need isolation", () => {
    const reads = [
      "const x = process.env.FOO;",
      "if (process.env.FOO === '1') run();",
      "if (globalThis.answer == 42) run();",
      "const y = process.env.foo ?? 'fallback';",
    ];
    for (const source of reads) expect(probe(source), source).toBe(false);
  });
});
