import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { JsonlCapitalStore, MemoryCapitalStore } from "../src/store.ts";
describe("capital store append shape", () => {
  test("non-object payloads throw before anything is stored", () => {
    const memory = new MemoryCapitalStore();
    expect(() => memory.appendEvent("x" as never)).toThrow();
    expect(() => memory.appendRead(null as never)).toThrow();
    expect(memory.load()).toEqual({ events: [], reads: [] });
    const path = join(mkdtempSync(join(tmpdir(), "capital-append-")), "log.jsonl");
    const jsonl = new JsonlCapitalStore(path);
    expect(() => jsonl.appendEvent(["x"] as never)).toThrow();
    expect(() => jsonl.appendRead(42 as never)).toThrow();
    expect(jsonl.load()).toEqual({ events: [], reads: [] });
    jsonl.appendEvent({ id: "e1" } as never);
    expect(jsonl.load().events).toHaveLength(1);
  });
});
