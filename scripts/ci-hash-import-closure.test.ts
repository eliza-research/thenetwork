import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { importClosure } from "./ci-hash.ts";

describe("CI import closure spellings", () => {
  test("directory tsx index and mjs-to-mts imports are followed", () => {
    const root = mkdtempSync(join(tmpdir(), "ci-hash-closure-"));
    mkdirSync(join(root, "src", "widget"), { recursive: true });
    writeFileSync(join(root, "src", "entry.ts"), 'import "./widget";\nimport "./helper.mjs";\nimport "./plain.js";\n');
    writeFileSync(join(root, "src", "widget", "index.tsx"), "export const w = 1;\n");
    writeFileSync(join(root, "src", "helper.mts"), "export const h = 1;\n");
    writeFileSync(join(root, "src", "plain.ts"), "export const p = 1;\n");
    const closure = importClosure(["src/entry.ts"], root);
    expect(closure.has(join("src", "widget", "index.tsx"))).toBe(true);
    expect(closure.has(join("src", "helper.mts"))).toBe(true);
    expect(closure.has(join("src", "plain.ts"))).toBe(true);
  });
  test("a missing import adds nothing", () => {
    const root = mkdtempSync(join(tmpdir(), "ci-hash-closure-"));
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "entry.ts"), 'import "./gone.mjs";\n');
    expect([...importClosure(["src/entry.ts"], root)]).toEqual([join("src", "entry.ts")]);
  });
});
