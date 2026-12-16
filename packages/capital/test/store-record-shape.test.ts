import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { JsonlCapitalStore } from "../src/store.ts";
const load = (line: string) => {
  const path = join(mkdtempSync(join(tmpdir(), "capital-store-")), "log.jsonl");
  writeFileSync(path, `${line}\n`);
  return new JsonlCapitalStore(path).load();
};
describe("JsonlCapitalStore record shape", () => {
  test("non-object payloads and extra keys throw", () => {
    expect(() => load(JSON.stringify({ event: "not-an-object" }))).toThrow();
    expect(() => load(JSON.stringify({ read: 42 }))).toThrow();
    expect(() => load(JSON.stringify({ event: { id: "e1" }, extra: 1 }))).toThrow();
    expect(load(JSON.stringify({ event: { id: "e1" } })).events).toHaveLength(1);
  });
});
